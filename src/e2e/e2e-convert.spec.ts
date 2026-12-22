import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vite-plus/test";

import { fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import { rulesyncArgs, rulesyncCmd, useTestDirectory } from "./e2e-helper.js";

const execFileAsync = promisify(execFile);

async function runConvert({
  from,
  to,
  features,
  dryRun,
  env,
}: {
  from: string;
  to: string;
  features?: string;
  dryRun?: boolean;
  env?: Record<string, string>;
}): Promise<{ stdout: string; stderr: string }> {
  const args = [
    ...rulesyncArgs,
    "convert",
    "--from",
    from,
    "--to",
    to,
    ...(features ? ["--features", features] : []),
    ...(dryRun ? ["--dry-run"] : []),
  ];
  return execFileAsync(rulesyncCmd, args, env ? { env: { ...process.env, ...env } } : {});
}

type ConvertScenario = {
  feature: string;
  from: string;
  to: string;
  setup: (testDir: string) => Promise<void>;
  verify: (testDir: string) => Promise<void>;
};

const cursorRule = `---
description: Test rule
globs: "**/*"
alwaysApply: true
---

# Overview

This is a rule for convert e2e testing.
`;

const mcpContent = JSON.stringify(
  {
    mcpServers: {
      "test-server": { type: "stdio", command: "echo", args: ["hello"], env: {} },
    },
  },
  null,
  2,
);

const hooksContent = JSON.stringify(
  {
    hooks: {
      SessionStart: [
        {
          matcher: "",
          hooks: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
        },
      ],
    },
  },
  null,
  2,
);

const opencodePermissions = JSON.stringify(
  {
    permission: {
      bash: { "git status *": "allow", "rm -rf *": "deny" },
      read: { ".env": "deny" },
    },
  },
  null,
  2,
);

const subagentBody = `---
name: planner
description: "Plans implementation tasks"
---
You are the planner. Analyze files and create a plan.
`;

const skillBody = `---
name: test-skill
description: "A test skill for E2E convert testing"
---
This is the test skill body content.`;

const scenarios: ConvertScenario[] = [
  // --- rules: multiple source tools to exercise different parsers ---
  {
    feature: "rules",
    from: "cursor",
    to: "claudecode",
    setup: async (dir) => {
      await writeFileContent(join(dir, ".cursor", "rules", "overview.mdc"), cursorRule);
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".claude", "rules", "overview.md"));
      expect(content).toContain("convert e2e testing");
    },
  },
  {
    feature: "rules",
    from: "copilot",
    to: "claudecode",
    setup: async (dir) => {
      await writeFileContent(
        join(dir, ".github", "instructions", "overview.instructions.md"),
        `---\napplyTo: "**/*"\n---\n\n# Overview\n\nThis is a rule for convert e2e testing.\n`,
      );
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".claude", "rules", "overview.md"));
      expect(content).toContain("convert e2e testing");
    },
  },

  // --- mcp ---
  {
    feature: "mcp",
    from: "claudecode",
    to: "cursor",
    setup: async (dir) => {
      await writeFileContent(join(dir, ".mcp.json"), mcpContent);
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".cursor", "mcp.json"));
      expect(content).toContain("test-server");
    },
  },
  {
    feature: "mcp",
    from: "cursor",
    to: "claudecode",
    setup: async (dir) => {
      await writeFileContent(join(dir, ".cursor", "mcp.json"), mcpContent);
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".mcp.json"));
      expect(content).toContain("test-server");
    },
  },

  // --- commands ---
  {
    feature: "commands",
    from: "claudecode",
    to: "cursor",
    setup: async (dir) => {
      await writeFileContent(
        join(dir, ".claude", "commands", "review-pr.md"),
        "Review the PR diff and provide feedback.",
      );
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".cursor", "commands", "review-pr.md"));
      expect(content).toContain("Review the PR diff and provide feedback.");
    },
  },
  {
    feature: "commands",
    from: "cursor",
    to: "claudecode",
    setup: async (dir) => {
      await writeFileContent(
        join(dir, ".cursor", "commands", "review-pr.md"),
        "Review the PR diff and provide feedback.",
      );
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".claude", "commands", "review-pr.md"));
      expect(content).toContain("Review the PR diff and provide feedback.");
    },
  },

  // --- subagents ---
  {
    feature: "subagents",
    from: "claudecode",
    to: "cursor",
    setup: async (dir) => {
      await writeFileContent(join(dir, ".claude", "agents", "planner.md"), subagentBody);
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".cursor", "agents", "planner.md"));
      expect(content).toContain("Analyze files and create a plan.");
    },
  },

  // --- skills ---
  {
    feature: "skills",
    from: "claudecode",
    to: "cursor",
    setup: async (dir) => {
      await writeFileContent(join(dir, ".claude", "skills", "test-skill", "SKILL.md"), skillBody);
    },
    verify: async (dir) => {
      const content = await readFileContent(
        join(dir, ".cursor", "skills", "test-skill", "SKILL.md"),
      );
      expect(content).toContain("test skill body content");
    },
  },

  // --- hooks ---
  {
    feature: "hooks",
    from: "claudecode",
    to: "cursor",
    setup: async (dir) => {
      await writeFileContent(join(dir, ".claude", "settings.json"), hooksContent);
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".cursor", "hooks.json"));
      const parsed = JSON.parse(content);
      expect(parsed.hooks).toBeDefined();
      expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/session-start.sh");
    },
  },

  // --- permissions ---
  {
    feature: "permissions",
    from: "opencode",
    to: "claudecode",
    setup: async (dir) => {
      await writeFileContent(join(dir, "opencode.json"), opencodePermissions);
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".claude", "settings.json"));
      const parsed = JSON.parse(content);
      expect(parsed.permissions.allow).toEqual(expect.arrayContaining(["Bash(git status *)"]));
      expect(parsed.permissions.deny).toEqual(
        expect.arrayContaining([expect.stringContaining(".env")]),
      );
    },
  },

  // --- ignore ---
  {
    feature: "ignore",
    from: "roo",
    to: "cursor",
    setup: async (dir) => {
      await writeFileContent(join(dir, ".rooignore"), "tmp/\ncredentials/\n*.secret\n");
    },
    verify: async (dir) => {
      const content = await readFileContent(join(dir, ".cursorignore"));
      expect(content).toContain("tmp/");
      expect(content).toContain("credentials/");
    },
  },
];

describe("E2E: convert", () => {
  const { getTestDir } = useTestDirectory();

  it.each(scenarios)(
    "should convert $feature from $from to $to without writing .rulesync files",
    async ({ feature, from, to, setup, verify }) => {
      const testDir = getTestDir();

      await setup(testDir);
      await runConvert({ from, to, features: feature });
      await verify(testDir);

      // The key invariant this command sells: nothing is persisted to
      // `.rulesync/` — rulesync file instances live in memory only.
      const rulesyncDirExists = await fileExists(join(testDir, ".rulesync"));
      expect(rulesyncDirExists).toBe(false);
    },
  );

  it("should convert rules to multiple destinations in one invocation", async () => {
    const testDir = getTestDir();

    const multiRule = `---
description: Multi destination rule
globs: "**/*"
alwaysApply: true
---

# Multi

This rule is converted to multiple tools.
`;
    await writeFileContent(join(testDir, ".cursor", "rules", "overview.mdc"), multiRule);

    await runConvert({ from: "cursor", to: "claudecode,copilot", features: "rules" });

    const claudeContent = await readFileContent(join(testDir, ".claude", "rules", "overview.md"));
    expect(claudeContent).toContain("converted to multiple tools");

    const copilotContent = await readFileContent(
      join(testDir, ".github", "instructions", "overview.instructions.md"),
    );
    expect(copilotContent).toContain("converted to multiple tools");

    const rulesyncDirExists = await fileExists(join(testDir, ".rulesync"));
    expect(rulesyncDirExists).toBe(false);
  });

  it("should not write any destination files when --dry-run is passed", async () => {
    const testDir = getTestDir();
    await writeFileContent(join(testDir, ".cursor", "rules", "overview.mdc"), cursorRule);

    const { stdout } = await runConvert({
      from: "cursor",
      to: "claudecode",
      features: "rules",
      dryRun: true,
      env: { NODE_ENV: "e2e" },
    });

    // Dry-run summary must advertise itself; no destination file should be written.
    expect(stdout).toContain("[DRY RUN]");
    const destExists = await fileExists(join(testDir, ".claude", "rules", "overview.md"));
    expect(destExists).toBe(false);

    const rulesyncDirExists = await fileExists(join(testDir, ".rulesync"));
    expect(rulesyncDirExists).toBe(false);
  });

  it.each([
    { to: "opencodev1", plugin: join(".opencode", "plugins", "rulesync-hooks.js") },
    { to: "opencode", plugin: join(".opencode", "plugins", "rulesync-hooks.js") },
    { to: "kilo", plugin: join(".kilo", "plugins", "rulesync-hooks.js") },
    { to: "mimocode", plugin: join(".mimocode", "plugins", "rulesync-hooks.js") },
  ])(
    "should refuse a Cursor hook's non-boolean failClosed without writing the $to plugin",
    async ({ to, plugin }) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, ".cursor", "hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              { command: "echo guard", failClosed: 'true); console.log("INJECTED"); (0' },
            ],
          },
        }),
      );

      await expect(
        runConvert({ from: "cursor", to, features: "hooks", env: { NODE_ENV: "e2e" } }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          // Rulesync prints the path with `/` on every platform.
          'Invalid hooks in .cursor/hooks.json: the "failClosed" of a "preToolUse" hook is not a boolean',
        ),
      });
      expect(await fileExists(join(testDir, plugin))).toBe(false);
      expect(await fileExists(join(testDir, ".rulesync"))).toBe(false);
    },
  );

  it.each([
    {
      from: "grokbuild",
      // As Rulesync prints it, with `/` on every platform.
      file: ".grok/hooks/rulesync.json",
      content: {
        hooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: "echo guard", failClosed: "true" }] }],
        },
      },
    },
    {
      from: "devin",
      file: ".devin/hooks.v1.json",
      content: {
        PreToolUse: [
          {
            matcher: "exec",
            hooks: [{ type: "command", command: "echo guard", fail_closed: "true" }],
          },
        ],
      },
    },
  ])(
    "should refuse a $from hook whose fail-closed flag is not a boolean",
    async ({ from, file, content }) => {
      const testDir = getTestDir();
      await writeFileContent(join(testDir, file), JSON.stringify(content));

      await expect(
        runConvert({ from, to: "claudecode", features: "hooks", env: { NODE_ENV: "e2e" } }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          `Invalid hooks in ${file}: the "failClosed" of a "preToolUse" hook is not a boolean`,
        ),
      });
      expect(await fileExists(join(testDir, ".claude"))).toBe(false);
    },
  );

  it("should convert a Cursor hook with a multi-line command and a string timeout", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".cursor", "hooks.json"),
      JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ command: "echo guard\n", timeout: "5", failClosed: true }] },
      }),
    );

    await runConvert({ from: "cursor", to: "opencodev1", features: "hooks" });

    const content = await readFileContent(
      join(testDir, ".opencode", "plugins", "rulesync-hooks.js"),
    );
    expect(content).toContain('command: "echo guard\\n"');
    expect(content).toContain("seconds: 5 }), true);");
  });

  it("should skip a provider whose base URL may hold a key when converting models", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        providers: {
          corp: {
            package: "aisdk:@ai-sdk/openai-compatible",
            env: ["CORP_KEY"],
            settings: { baseURL: "https://gw.example.com/v1?api_key=LITERAL" },
            models: { m1: { name: "M1" } },
          },
          local: {
            package: "aisdk:@ai-sdk/openai-compatible",
            env: ["LOCAL_KEY"],
            settings: { baseURL: "http://127.0.0.1:5678/v1" },
            models: { "qwen3-coder": { name: "Qwen3 Coder" } },
          },
        },
      }),
    );

    const { stdout, stderr } = await runConvert({
      from: "opencode",
      to: "qwencode",
      features: "models",
      env: { NODE_ENV: "e2e" },
    });

    const settings = await readFileContent(join(testDir, ".qwen", "settings.json"));
    expect(Object.keys(JSON.parse(settings).modelProviders)).toEqual(["local"]);
    expect(settings).not.toContain("LITERAL");
    const output = `${stdout}${stderr}`;
    expect(output).toContain(
      'provider "corp" has a base URL (`settings.baseURL`) with a query string',
    );
    expect(output).toContain("so the provider is skipped: it is not imported or converted");
    expect(output).not.toContain("LITERAL");
  });

  it("should fail when --to contains the source tool", async () => {
    const testDir = getTestDir();
    await writeFileContent(join(testDir, ".cursor", "rules", "overview.mdc"), cursorRule);

    await expect(
      runConvert({
        from: "cursor",
        to: "claudecode,cursor",
        features: "rules",
        env: { NODE_ENV: "e2e" },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("must not include the source tool"),
    });
  });
});
