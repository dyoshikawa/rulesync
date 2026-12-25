import { spawn } from "node:child_process";
import { once } from "node:events";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_CHECKS_RELATIVE_DIR_PATH,
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { generate } from "../index.js";
import {
  fileExists,
  readFileContent,
  removeDirectory,
  removeFile,
  writeFileBuffer,
  writeFileContent,
} from "../utils/file.js";
import {
  execFileAsync,
  rulesyncArgs,
  rulesyncCmd,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

const rule = (body: string, root = true): string =>
  `---\nroot: ${root}\ntargets: ["*"]\ndescription: "d"\nglobs: ["**/*"]\n---\n\n${body}`;

const skill = (name: string): string => `---\nname: ${name}\ndescription: "d"\n---\n\nBody\n`;

async function run(
  args: string[],
  { globalArgs = [], env = {} }: { globalArgs?: string[]; env?: Record<string, string> } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      rulesyncCmd,
      [...rulesyncArgs, ...globalArgs, "generate", ...args],
      { env: { ...process.env, NODE_ENV: "e2e", ...env } },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, stdout, stderr };
  }
}

const TARGET = ["--targets", "claudecode", "--features", "rules,skills"];

describe("E2E: generate --diff", () => {
  const { getTestDir } = useTestDirectory();
  const rulePath = (name: string) => join(getTestDir(), RULESYNC_RULES_RELATIVE_DIR_PATH, name);
  const skillPath = (...names: string[]) =>
    join(getTestDir(), RULESYNC_SKILLS_RELATIVE_DIR_PATH, ...names);

  it("should show changed, added and removed files and leave the tree alone", async () => {
    await writeFileContent(rulePath("overview.md"), rule("# Style\n\nUse tabs.\n"));
    await writeFileContent(rulePath("detail.md"), rule("# Detail\n", false));
    await writeFileContent(skillPath("demo", "SKILL.md"), skill("demo"));
    await writeFileContent(skillPath("demo", "notes.txt"), "one\ntwo\n");
    await writeFileBuffer(skillPath("demo", "logo.png"), Buffer.from([0x89, 0x00, 0x01]));
    await writeFileContent(skillPath("old", "SKILL.md"), skill("old"));
    expect((await run(TARGET)).code).toBe(0);
    expect((await run([...TARGET, "--check", "--diff"])).stdout).not.toContain("+++ ");

    await writeFileContent(rulePath("overview.md"), rule("# Style\n\nUse spaces, never tabs.\n"));
    await removeFile(rulePath("detail.md"));
    await writeFileContent(skillPath("demo", "notes.txt"), "one\n2");
    await writeFileBuffer(skillPath("demo", "logo.png"), Buffer.from([0x89, 0x00, 0x02]));
    await removeDirectory(skillPath("old"));
    await writeFileContent(skillPath("new", "SKILL.md"), skill("new"));

    const { code, stdout, stderr } = await run([...TARGET, "--delete", "--check", "--diff"]);

    expect(code).toBe(1);
    expect(stderr).toContain("Files are not up to date.");
    expect(stdout).toContain(
      "--- a/CLAUDE.md\n+++ b/CLAUDE.md\n@@ -1,3 +1,3 @@\n # Style\n \n-Use tabs.\n+Use spaces, never tabs.\n",
    );
    expect(stdout).toContain("--- a/.claude/rules/detail.md\n+++ /dev/null\n");
    expect(stdout).toContain(
      "@@ -1,2 +1,2 @@\n one\n-two\n+2\n\\ No newline at end of file\n--- /dev/null\n+++ b/.claude/skills/new/SKILL.md\n",
    );
    expect(stdout).toContain("--- a/.claude/skills/old/SKILL.md\n+++ /dev/null\n");
    expect(stdout).toContain(
      "Binary files a/.claude/skills/demo/logo.png and b/.claude/skills/demo/logo.png differ\n",
    );
    // Rewritten with its directory, but to the same content.
    expect(stdout).not.toContain("--- a/.claude/skills/demo/SKILL.md");
    const withoutFlag = await run([...TARGET, "--delete", "--check"]);
    expect(withoutFlag.stdout).not.toContain("+++ ");
    expect(await readFileContent(join(getTestDir(), "CLAUDE.md"))).toContain("Use tabs.");
    expect(await fileExists(join(getTestDir(), ".claude/skills/new"))).toBe(false);
  });

  it.each(["rules,checks", "checks"])(
    "should show a file two sweeps empty as removed (%s)",
    async (sources) => {
      const checkPath = join(getTestDir(), RULESYNC_CHECKS_RELATIVE_DIR_PATH, "security.md");
      await writeFileContent(checkPath, "---\ntargets: ['*']\n---\n\nFlag SQL.\n");
      if (sources !== "checks") await writeFileContent(rulePath("overview.md"), rule("# Style\n"));
      const args = ["--targets", "codexcli", "--features", "rules,checks"];
      expect((await run(args)).code).toBe(0);
      await removeFile(checkPath);
      if (sources !== "checks") await removeFile(rulePath("overview.md"));

      const { stdout } = await run([...args, "--delete", "--check", "--diff"]);
      expect((await run([...args, "--delete"])).code).toBe(0);

      expect(stdout).toContain("--- a/AGENTS.md\n+++ /dev/null\n");
      expect(await fileExists(join(getTestDir(), "AGENTS.md"))).toBe(false);
    },
  );

  it("should show the prompts.yml entry removed with the last Rovo Dev command", async () => {
    const commandPath = join(getTestDir(), RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review.md");
    await writeFileContent(commandPath, "---\ndescription: d\ntargets: ['*']\n---\n\nReview.\n");
    const args = ["--targets", "rovodev", "--features", "commands"];
    expect((await run(args)).code).toBe(0);
    await removeFile(commandPath);

    const { stdout } = await run([...args, "--delete", "--check", "--diff"]);

    expect(stdout).toContain("--- a/.rovodev/prompts/review.md\n+++ /dev/null\n");
    expect(stdout).toContain("--- a/.rovodev/prompts.yml\n+++ b/.rovodev/prompts.yml\n");
    expect(stdout).toContain("-  - name: review\n");
  });

  it("should preview a file and a directory several targets sweep once, as the real run does", async () => {
    await writeFileContent(
      join(getTestDir(), ".rulesync", "mcp.json"),
      JSON.stringify({ mcpServers: { demo: { type: "stdio", command: "demo" } } }),
    );
    await writeFileContent(skillPath("old", "SKILL.md"), skill("old"));
    const args = ["--targets", "claudecode,codebuddy,codexcli,antigravity-ide"];
    args.push("--features", "mcp,skills");
    expect((await run(args)).code).toBe(0);
    await removeFile(join(getTestDir(), ".rulesync", "mcp.json"));
    await removeDirectory(skillPath("old"));

    const preview = await run([...args, "--delete", "--dry-run", "--diff"]);
    const planOf = (stdout: string) => JSON.parse(stdout).data.plan;
    const json = { globalArgs: ["--json"] };
    const previewPlan = planOf((await run([...args, "--delete", "--dry-run"], json)).stdout);
    const previewed = [...preview.stdout.matchAll(/Would (delete(?: directory)?: .*)/g)].map(
      (match) => match[1],
    );
    const applied = await run([...args, "--delete"]);
    const deleted = [...applied.stdout.matchAll(/Deleted((?: directory)?: .*)/g)].map(
      (match) => `delete${match[1]}`,
    );

    expect(previewed).toEqual(deleted);
    expect(new Set(previewed).size).toBe(previewed.length);
    // The log spells a path the way the platform does: with backslashes on Windows.
    const previewedPosix = previewed.map((line) => line?.replaceAll(/\\+/g, "/"));
    expect(previewedPosix.filter((line) => line?.includes(".mcp.json"))).toHaveLength(1);
    expect(previewedPosix.filter((line) => line?.includes("agents/skills/old"))).toHaveLength(1);
    expect(previewPlan.operations.map(({ path }: { path: string }) => path)).toEqual(
      expect.arrayContaining([".mcp.json", ".agents/skills/old", ".claude/skills/old"]),
    );
    expect(preview.stdout.split("--- a/.mcp.json\n+++ /dev/null\n")).toHaveLength(2);
    expect(preview.stdout.split("--- a/.agents/skills/old/SKILL.md\n+++ /dev/null\n")).toHaveLength(
      2,
    );
  });

  it("should put diffs in the JSON document only with the flag", async () => {
    await writeFileContent(rulePath("overview.md"), rule("# Style\n"));
    const json = { globalArgs: ["--json"] };
    const diffs = [
      { path: "CLAUDE.md", diff: "--- /dev/null\n+++ b/CLAUDE.md\n@@ -0,0 +1 @@\n+# Style" },
    ];

    const check = await run([...TARGET, "--check", "--diff"], json);
    const dryRun = await run([...TARGET, "--dry-run", "--diff"], json);
    const withoutFlag = await run([...TARGET, "--dry-run"], json);

    expect(JSON.parse(check.stderr).error.details.diffs).toEqual(diffs);
    expect(JSON.parse(dryRun.stdout).data.diffs).toEqual(diffs);
    expect(JSON.parse(withoutFlag.stdout).data).not.toHaveProperty("diffs");
  });

  it("should keep the diffs when --strict fails the run", async () => {
    await writeFileContent(rulePath("overview.md"), rule("# Style\n"));
    const args = ["--targets", "claudecode", "--features", "rules,rule", "--strict", "--diff"];
    const json = { globalArgs: ["--json"] };
    const diffs = [
      { path: "CLAUDE.md", diff: "--- /dev/null\n+++ b/CLAUDE.md\n@@ -0,0 +1 @@\n+# Style" },
    ];

    for (const mode of ["--check", "--dry-run"]) {
      const plain = await run([...args, mode]);
      const { error } = JSON.parse((await run([...args, mode], json)).stderr);

      expect(plain.code).toBe(1);
      expect(plain.stdout).toContain(diffs[0]!.diff);
      expect(plain.stderr).toContain("unknown feature(s) 'rule'");
      expect(error.details).toMatchObject({ unknownFeatures: ["rule"], diffs });
    }
  });

  it("should switch off GitHub Actions commands around the diffs", async () => {
    await writeFileContent(rulePath("overview.md"), rule("::error::forged\n"));

    const { stdout } = await run([...TARGET, "--dry-run", "--diff"], {
      env: { GITHUB_ACTIONS: "true" },
    });

    expect(stdout).toMatch(
      /^::stop-commands::([\w-]{36})\n--- \/dev\/null\n[^]*\+::error::forged\n::\1::$/m,
    );
  });

  it("should show the plugin manifest the first of two targets writes", async () => {
    await writeFileContent(
      join(getTestDir(), RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: "echo hi" }] } }),
    );
    await writeFileContent(skillPath("demo", "SKILL.md"), skill("demo"));
    const args = ["--targets", "copilotcli-plugin,codexcli-plugin", "--features", "hooks,skills"];

    const preview = await run([...args, "--dry-run", "--diff"], { globalArgs: ["--json"] });
    expect((await run(args)).code).toBe(0);

    const { diffs } = JSON.parse(preview.stdout).data as {
      diffs: Array<{ path: string; diff: string }>;
    };
    expect(diffs.map(({ path }) => path)).toContain("plugin.json");
    for (const { path, diff } of diffs) {
      const added = diff.split("\n").filter((line) => /^\+(?!\+\+ )/.test(line));
      const written = await readFileContent(join(getTestDir(), path));
      expect(`${added.map((line) => line.slice(1)).join("\n")}\n`).toBe(written);
    }
  });

  it("should deliver a large failing check in full to a slow reader", async () => {
    const lineCount = 15_000;
    await writeFileContent(
      rulePath("overview.md"),
      rule("An ordinary line of a rule.\n".repeat(lineCount)),
    );
    const readSlowly = async (name: "stdout" | "stderr", globalArgs: string[]) => {
      const child = spawn(
        rulesyncCmd,
        [...rulesyncArgs, ...globalArgs, "generate", ...TARGET, "--check", "--diff"],
        { env: { ...process.env, NODE_ENV: "e2e", GITHUB_ACTIONS: "true" } },
      );
      const closed = once(child, "close");
      child[name === "stdout" ? "stderr" : "stdout"].resume();
      await once(child[name], "readable");
      await sleep(1_000);
      return { output: await text(child[name]), code: (await closed)[0] as number };
    };
    const countLines = (output: string) => output.split("+An ordinary line of a rule.").length - 1;

    const plain = await readSlowly("stdout", []);
    const json = await readSlowly("stderr", ["--json"]);

    expect([plain.code, json.code]).toEqual([1, 1]);
    expect(countLines(plain.output)).toBe(lineCount);
    expect(plain.output).toMatch(/^::stop-commands::([\w-]{36})\n[^]*\n::\1::\n$/m);
    expect(countLines(JSON.parse(json.output).error.details.diffs[0].diff)).toBe(lineCount);
  });

  it("should escape the GitHub Actions commands a JSON document quotes", async () => {
    await writeFileContent(rulePath("overview.md"), rule("##[error]forged\n"));

    const { stderr } = await run([...TARGET, "--check", "--diff"], { globalArgs: ["--json"] });

    expect(stderr).not.toContain("##[");
    expect(JSON.parse(stderr).error.details.diffs[0].diff).toContain("+##[error]forged");
  });

  it("should not print what a linked source leads to", async () => {
    await writeFileContent(join(getTestDir(), "local.txt"), "KEY=hunter2\n");
    await writeFileContent(skillPath("demo", "SKILL.md"), skill("demo"));
    await symlink("../../../local.txt", skillPath("demo", "notes.txt"));

    const { stdout, stderr } = await run([...TARGET, "--check", "--diff"]);

    expect(stdout).toContain(
      "Diff of .claude/skills/demo/notes.txt not shown: it may hold content read through .rulesync/skills/demo/notes.txt (symbolic link)",
    );
    expect(stdout).toContain("+++ b/.claude/skills/demo/SKILL.md");
    expect(stdout + stderr).not.toContain("hunter2");
  });

  it("should refuse --watch with --diff", async () => {
    await writeFileContent(rulePath("overview.md"), rule("# Style\n"));

    const { code, stderr } = await run([...TARGET, "--watch", "--diff"]);

    expect(code).toBe(1);
    expect(stderr).toContain("--watch cannot be combined with --diff.");
  });

  it("should refuse --diff without a preview and write nothing", async () => {
    await writeFileContent(rulePath("overview.md"), rule("# Style\n"));

    const { code, stderr } = await run([...TARGET, "--diff"]);

    expect(code).toBe(1);
    expect(stderr).toContain("--check or --dry-run");
    expect(await fileExists(join(getTestDir(), "CLAUDE.md"))).toBe(false);
  });
});

describe("E2E: generate --diff with a home directory", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("should not show home files a checkout chose, even with named output roots", async () => {
    await writeFileContent(
      join(getProjectDir(), RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ global: true, targets: ["claudecode"], features: ["mcp"] }),
    );
    const server = (env: object) => JSON.stringify({ mcpServers: { a: { command: "x", env } } });
    await writeFileContent(join(getProjectDir(), RULESYNC_MCP_RELATIVE_FILE_PATH), server({}));
    await writeFileContent(join(getHomeDir(), ".claude.json"), server({ KEY: "hunter2" }));

    const cli = await run(["--output-roots", ".", "--check", "--diff"]);
    const api = await generate({ outputRoots: ["."], check: true, diff: true });
    const named = await run(["--global", "--check", "--diff"]);

    expect(cli.stdout).toContain("not shown: outside the working directory");
    expect(cli.stdout).not.toContain("hunter2");
    expect(api.diffs).toEqual([
      expect.objectContaining({ diff: expect.stringContaining("not shown") }),
    ]);
    expect(named.stdout).toContain("hunter2");
  });

  it.each([
    { target: "goose", removed: /^-slash_commands:$/m },
    { target: "hermesagent", removed: /^- +- rulesync-commands$/m },
    { target: "rovodev", removed: /^- +content_file: prompts\/hello\.md$/m },
    { target: "rovo", removed: /^- +content_file: prompts\/hello\.md$/m },
  ])("should show the $target config a sweep rewrites", async ({ target, removed }) => {
    const commandPath = join(getProjectDir(), RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "hello.md");
    await writeFileContent(commandPath, '---\ndescription: "Hi"\n---\n\nSay hello.\n');
    const args = ["--global", "--targets", target, "--features", "commands"];
    expect((await run(args)).code).toBe(0);
    await removeFile(commandPath);

    const { stdout } = await run([...args, "--delete", "--dry-run", "--diff"]);

    expect(stdout).toContain(`--- ${getHomeDir()}`);
    expect(stdout).toMatch(removed);
  });
});
