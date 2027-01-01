import { readdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { makiGlobalConfigDir } from "../constants/maki-paths.js";
import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import {
  ensureDir,
  fileExists,
  readFileContent,
  removeFile,
  writeFileContent,
} from "../utils/file.js";
import { getHermesagentGlobalDir } from "../utils/hermesagent.js";
import {
  assertGenerateMatrixCoversTargets,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

const commandsGenerateTargets = [
  { target: "claudecode", outputPath: join(".claude", "commands", "review-pr.md") },
  { target: "claudecode-plugin", outputPath: join("commands", "review-pr.md") },
  { target: "augmentcode-plugin", outputPath: join("commands", "review-pr.md") },
  { target: "zcode-plugin", outputPath: join("commands", "review-pr.md") },
  { target: "kimi-code-plugin", outputPath: join("commands", "review-pr.md") },
  { target: "gitlabduo-plugin", outputPath: join("commands", "review-pr.md") },
  {
    target: "copilotcli-plugin",
    outputPath: join("com.github.copilot", "commands", "review-pr.md"),
  },
  { target: "cursor", outputPath: join(".cursor", "commands", "review-pr.md") },
  { target: "augmentcode", outputPath: join(".augment", "commands", "review-pr.md") },
  { target: "bob", outputPath: join(".bob", "commands", "review-pr.md") },
  { target: "copilot", outputPath: join(".github", "skills", "review-pr", "SKILL.md") },
  { target: "maki", outputPath: join(".maki", "commands", "review-pr.md") },
  { target: "aiderdesk", outputPath: join(".aider-desk", "commands", "review-pr.md") },
  { target: "mimocode", outputPath: join(".mimocode", "commands", "review-pr.md") },
  { target: "omp", outputPath: join(".omp", "commands", "review-pr.md") },
  { target: "gajaecode", outputPath: join(".gjc", "commands", "review-pr.md") },
  { target: "opencode", outputPath: join(".opencode", "commands", "review-pr.md") },
  { target: "opencodev1", outputPath: join(".opencode", "commands", "review-pr.md") },
  { target: "cline", outputPath: join(".clinerules", "workflows", "review-pr.md") },
  { target: "codebuddy", outputPath: join(".codebuddy", "commands", "review-pr.md") },
  { target: "codewhale", outputPath: join(".codewhale", "commands", "review-pr.md") },
  { target: "kilo", outputPath: join(".kilo", "commands", "review-pr.md") },
  { target: "tabnine", outputPath: join(".tabnine", "agent", "commands", "review-pr.toml") },
  { target: "continue", outputPath: join(".continue", "prompts", "review-pr.md") },
  { target: "commandcode", outputPath: join(".commandcode", "commands", "review-pr.md") },
  { target: "crush", outputPath: join(".crush", "commands", "review-pr.md") },
  { target: "qoder", outputPath: join(".qoder", "commands", "review-pr.md") },
  { target: "qodercn", outputPath: join(".qoder", "commands", "review-pr.md") },
  { target: "trae", outputPath: join(".trae", "commands", "review-pr.md") },
  { target: "theia", outputPath: join(".prompts", "review-pr.prompttemplate") },
  { target: "roo", outputPath: join(".roo", "commands", "review-pr.md") },
  { target: "zoocode", outputPath: join(".roo", "commands", "review-pr.md") },
  { target: "kiro", outputPath: join(".kiro", "prompts", "review-pr.md") },
  { target: "kiro-cli", outputPath: join(".kiro", "prompts", "review-pr.md") },
  { target: "kiro-ide", outputPath: join(".kiro", "prompts", "review-pr.md") },
  {
    target: "antigravity-ide",
    outputPath: join(".agents", "skills", "review-pr", "SKILL.md"),
  },
  {
    target: "antigravity-cli",
    outputPath: join(".agents", "skills", "review-pr", "SKILL.md"),
  },
  { target: "junie", outputPath: join(".junie", "commands", "review-pr.md") },
  { target: "takt", outputPath: join(".takt", "facets", "instructions", "review-pr.md") },
  { target: "pi", outputPath: join(".pi", "prompts", "review-pr.md") },
  // Devin slash commands are Skills; commands are emitted onto the skills surface.
  { target: "devin", outputPath: join(".devin", "skills", "review-pr", "SKILL.md") },
  // Warp's custom slash-command surface is skills, too.
  { target: "warp", outputPath: join(".warp", "skills", "review-pr", "SKILL.md") },
  // Kimi Code registers every Skill as a slash command, too.
  { target: "kimi-code", outputPath: join(".kimi-code", "skills", "review-pr", "SKILL.md") },
  { target: "factorydroid", outputPath: join(".factory", "commands", "review-pr.md") },
  { target: "freehand", outputPath: join(".freehand", "commands", "review-pr.md") },
  { target: "goose", outputPath: join(".goose", "recipes", "review-pr.yaml") },
  { target: "gitlabduo", outputPath: join(".agents", "commands", "review-pr.md") },
  { target: "grokbuild", outputPath: join(".grok", "commands", "review-pr.md") },
  // Hermes project commands ride a project plugin that resolves its specs
  // relative to its own installation, like the subagents plugin.
  { target: "hermesagent", outputPath: join(".hermes", "rulesync", "commands", "review-pr.json") },
  { target: "qwencode", outputPath: join(".qwen", "commands", "review-pr.md") },
  { target: "lettacode", outputPath: join(".commands", "review-pr.md") },
  { target: "reasonix", outputPath: join(".reasonix", "commands", "review-pr.md") },
  { target: "rovodev", outputPath: join(".rovodev", "prompts", "review-pr.md") },
  { target: "zcode", outputPath: join(".zcode", "commands", "review-pr.md") },
  // Zed exposes every skill as a slash command; commands go to `.agents/skills/`.
  { target: "zed", outputPath: join(".agents", "skills", "review-pr", "SKILL.md") },
  // Codex CLI removed custom prompts; commands are user-invoked skills.
  { target: "codexcli", outputPath: join(".agents", "skills", "review-pr", "SKILL.md") },
] as const;

const commandsGlobalTargets = [
  { target: "claudecode", outputPath: join(".claude", "commands", "review-pr.md") },
  { target: "cursor", outputPath: join(".cursor", "commands", "review-pr.md") },
  { target: "augmentcode", outputPath: join(".augment", "commands", "review-pr.md") },
  { target: "bob", outputPath: join(".bob", "commands", "review-pr.md") },
  { target: "tabnine", outputPath: join(".tabnine", "agent", "commands", "review-pr.toml") },
  { target: "continue", outputPath: join(".continue", "prompts", "review-pr.md") },
  { target: "commandcode", outputPath: join(".commandcode", "commands", "review-pr.md") },
  { target: "crush", outputPath: join(".config", "crush", "commands", "review-pr.md") },
  { target: "qoder", outputPath: join(".qoder", "commands", "review-pr.md") },
  { target: "qodercn", outputPath: join(".qoder-cn", "commands", "review-pr.md") },
  { target: "trae", outputPath: join(".trae", "commands", "review-pr.md") },
  { target: "maki", outputPath: join(makiGlobalConfigDir(), "commands", "review-pr.md") },
  { target: "aiderdesk", outputPath: join(".aider-desk", "commands", "review-pr.md") },
  { target: "mimocode", outputPath: join(".config", "mimocode", "commands", "review-pr.md") },
  { target: "omp", outputPath: join(".omp", "agent", "commands", "review-pr.md") },
  { target: "gajaecode", outputPath: join(".gjc", "agent", "commands", "review-pr.md") },
  { target: "opencode", outputPath: join(".config", "opencode", "commands", "review-pr.md") },
  { target: "opencodev1", outputPath: join(".config", "opencode", "commands", "review-pr.md") },
  { target: "codexcli", outputPath: join(".agents", "skills", "review-pr", "SKILL.md") },
  { target: "cline", outputPath: join("Documents", "Cline", "Workflows", "review-pr.md") },
  { target: "codebuddy", outputPath: join(".codebuddy", "commands", "review-pr.md") },
  { target: "codewhale", outputPath: join(".codewhale", "commands", "review-pr.md") },
  { target: "kilo", outputPath: join(".config", "kilo", "commands", "review-pr.md") },
  { target: "junie", outputPath: join(".junie", "commands", "review-pr.md") },
  { target: "kiro-cli", outputPath: join(".kiro", "prompts", "review-pr.md") },
  {
    target: "antigravity-ide",
    outputPath: join(".gemini", "config", "skills", "review-pr", "SKILL.md"),
  },
  {
    target: "antigravity-cli",
    outputPath: join(".gemini", "antigravity-cli", "skills", "review-pr", "SKILL.md"),
  },
  {
    target: "takt",
    outputPath: join(".takt", "facets", "instructions", "review-pr.md"),
  },
  { target: "pi", outputPath: join(".pi", "agent", "prompts", "review-pr.md") },
  {
    target: "devin",
    outputPath: join(".config", "devin", "skills", "review-pr", "SKILL.md"),
  },
  { target: "warp", outputPath: join(".warp", "skills", "review-pr", "SKILL.md") },
  { target: "kimi-code", outputPath: join(".kimi-code", "skills", "review-pr", "SKILL.md") },
  { target: "zed", outputPath: join(".agents", "skills", "review-pr", "SKILL.md") },
  { target: "copilot", outputPath: join(".copilot", "skills", "review-pr", "SKILL.md") },
  { target: "factorydroid", outputPath: join(".factory", "commands", "review-pr.md") },
  { target: "freehand", outputPath: join(".freehand", "commands", "review-pr.md") },
  { target: "goose", outputPath: join(".config", "goose", "recipes", "review-pr.yaml") },
  { target: "gitlabduo", outputPath: join(".gitlab", "duo", "commands", "review-pr.md") },
  { target: "grokbuild", outputPath: join(".grok", "commands", "review-pr.md") },
  { target: "qwencode", outputPath: join(".qwen", "commands", "review-pr.md") },
  { target: "roo", outputPath: join(".roo", "commands", "review-pr.md") },
  { target: "zoocode", outputPath: join(".roo", "commands", "review-pr.md") },
  // Hermes commands are global plugin-backed slash commands, separate from skills.
  {
    target: "hermesagent",
    outputPath: join(getHermesagentGlobalDir(), "rulesync", "commands", "review-pr.json"),
  },
  { target: "lettacode", outputPath: join(".letta", "commands", "review-pr.md") },
  { target: "reasonix", outputPath: join(".reasonix", "commands", "review-pr.md") },
  { target: "rovo", outputPath: join(".rovo", "prompts", "review-pr.md") },
  { target: "rovodev", outputPath: join(".rovodev", "prompts", "review-pr.md") },
  { target: "zcode", outputPath: join(".zcode", "commands", "review-pr.md") },
] as const;

describe("E2E: commands", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native commands tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: CommandsProcessor,
      testedTargets: commandsGenerateTargets.map((e) => e.target),
    });
  });

  it.each(commandsGenerateTargets)(
    "should generate $target commands",
    async ({ target, outputPath }) => {
      const testDir = getTestDir();

      const commandContent = `---
description: "Review a pull request"
targets: ["*"]
---
Check the PR diff and provide feedback.
`;
      await writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
        commandContent,
      );

      // Project generation can still enable a project plugin in the user's
      // tool profile (Hermes Agent), so keep the home directory in the sandbox.
      const homeDir = join(testDir, "home");
      await runGenerate({ target, features: "commands", env: { HOME_DIR: homeDir } });

      const generatedContent = await readFileContent(join(testDir, outputPath));
      expect(generatedContent).toContain("Check the PR diff and provide feedback.");

      if (target === "hermesagent") {
        expect(
          await readFileContent(join(homeDir, getHermesagentGlobalDir(), "config.yaml")),
        ).toContain("rulesync-commands");
        expect(
          await readFileContent(
            join(testDir, ".hermes", "plugins", "rulesync-commands", "__init__.py"),
          ),
        ).toContain('Path(__file__).resolve().parents[2] / "rulesync" / "commands"');
      }
    },
  );

  it("should generate a rovodev prompts.yml manifest alongside the content file", async () => {
    const testDir = getTestDir();

    const commandContent = `---
description: "Review a pull request"
targets: ["*"]
---
Check the PR diff and provide feedback.
`;
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      commandContent,
    );

    await runGenerate({ target: "rovodev", features: "commands" });

    // The content file holds the raw prompt body (no frontmatter).
    const contentFile = await readFileContent(join(testDir, ".rovodev", "prompts", "review-pr.md"));
    expect(contentFile.trim()).toBe("Check the PR diff and provide feedback.");

    // The manifest indexes the prompt by name/description/content_file.
    const manifest = await readFileContent(join(testDir, ".rovodev", "prompts.yml"));
    expect(manifest).toContain("name: review-pr");
    expect(manifest).toContain("description: Review a pull request");
    expect(manifest).toContain("content_file: prompts/review-pr.md");
  });

  it("should generate crush commands as bare Markdown and keep nested paths", async () => {
    const testDir = getTestDir();

    // Crush sends the whole file as the prompt, so no frontmatter is written,
    // and `git/commit.md` is listed as `project:git:commit`.
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "git", "commit.md"),
      `---
description: "Write a commit message"
targets: ["*"]
---
Write a commit message for $ARGUMENTS.
`,
    );

    await runGenerate({ target: "crush", features: "commands" });

    const generated = await readFileContent(
      join(testDir, ".crush", "commands", "git", "commit.md"),
    );
    expect(generated.trim()).toBe("Write a commit message for $ARGUMENTS.");
  });

  it.each([{ target: "agentsmd", outputPath: join(".agents", "commands", "review-pr.md") }])(
    "should generate $target simulated commands",
    async ({ target, outputPath }) => {
      const testDir = getTestDir();

      const commandContent = `---
description: "Review a pull request"
targets: ["*"]
---
Check the PR diff and provide feedback.
`;
      await writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
        commandContent,
      );

      await runGenerate({ target, features: "commands", simulateCommands: true });

      const generatedContent = await readFileContent(join(testDir, outputPath));
      expect(generatedContent).toContain("Check the PR diff and provide feedback.");
    },
  );

  it.each([
    { target: "claudecode", orphanPath: join(".claude", "commands", "orphan.md") },
    { target: "cursor", orphanPath: join(".cursor", "commands", "orphan.md") },
    { target: "augmentcode", orphanPath: join(".augment", "commands", "orphan.md") },
    { target: "bob", orphanPath: join(".bob", "commands", "orphan.md") },
    { target: "tabnine", orphanPath: join(".tabnine", "agent", "commands", "orphan.toml") },
    { target: "continue", orphanPath: join(".continue", "prompts", "orphan.md") },
    { target: "commandcode", orphanPath: join(".commandcode", "commands", "orphan.md") },
    { target: "crush", orphanPath: join(".crush", "commands", "orphan.md") },
    { target: "qoder", orphanPath: join(".qoder", "commands", "orphan.md") },
    { target: "trae", orphanPath: join(".trae", "commands", "orphan.md") },
    { target: "copilot", orphanPath: join(".github", "prompts", "orphan.prompt.md") },
    { target: "maki", orphanPath: join(".maki", "commands", "orphan.md") },
    { target: "aiderdesk", orphanPath: join(".aider-desk", "commands", "orphan.md") },
    { target: "mimocode", orphanPath: join(".mimocode", "commands", "orphan.md") },
    { target: "omp", orphanPath: join(".omp", "commands", "orphan.md") },
    { target: "gajaecode", orphanPath: join(".gjc", "commands", "orphan.md") },
    { target: "opencode", orphanPath: join(".opencode", "commands", "orphan.md") },
    { target: "opencodev1", orphanPath: join(".opencode", "commands", "orphan.md") },
    { target: "cline", orphanPath: join(".clinerules", "workflows", "orphan.md") },
    { target: "codebuddy", orphanPath: join(".codebuddy", "commands", "orphan.md") },
    { target: "codewhale", orphanPath: join(".codewhale", "commands", "orphan.md") },
    { target: "kilo", orphanPath: join(".kilo", "commands", "orphan.md") },
    { target: "roo", orphanPath: join(".roo", "commands", "orphan.md") },
    { target: "kiro", orphanPath: join(".kiro", "prompts", "orphan.md") },
    { target: "antigravity-ide", orphanPath: join(".agents", "workflows", "orphan.md") },
    { target: "antigravity-cli", orphanPath: join(".agents", "workflows", "orphan.md") },
    { target: "junie", orphanPath: join(".junie", "commands", "orphan.md") },
    { target: "pi", orphanPath: join(".pi", "prompts", "orphan.md") },
    { target: "factorydroid", orphanPath: join(".factory", "commands", "orphan.md") },
    { target: "freehand", orphanPath: join(".freehand", "commands", "orphan.md") },
    { target: "goose", orphanPath: join(".goose", "recipes", "orphan.yaml") },
    { target: "gitlabduo", orphanPath: join(".agents", "commands", "orphan.md") },
    { target: "grokbuild", orphanPath: join(".grok", "commands", "orphan.md") },
    { target: "rovodev", orphanPath: join(".rovodev", "prompts", "orphan.md") },
  ])(
    "should fail in check mode when delete would remove an orphan $target command file",
    async ({ target, orphanPath }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
      await writeFileContent(join(testDir, orphanPath), "# orphan\n");

      await expect(
        runGenerate({
          target,
          features: "commands",
          deleteFiles: true,
          check: true,
          env: { NODE_ENV: "e2e" },
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          "Files are not up to date. Run 'rulesync generate' to update.",
        ),
      });

      expect(await readFileContent(join(testDir, orphanPath))).toBe("# orphan\n");
    },
  );

  it.skipIf(process.platform === "win32")(
    "should keep both targets' commands when one commands directory is a link to the other",
    async () => {
      // `.cursor/commands -> .claude/commands` is one directory under two
      // spellings, so the cursor sweep must not read the claudecode-only
      // command as its orphan.
      const testDir = getTestDir();
      const stalePath = join(testDir, ".claude", "commands", "left-over.md");
      await writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "claude-only.md"),
        [
          "---",
          'targets: ["claudecode"]',
          'description: "Claude only"',
          "---",
          "Claude body.",
        ].join("\n"),
      );
      await writeFileContent(stalePath, "# left over\n");
      await ensureDir(join(testDir, ".cursor"));
      await symlink(join(testDir, ".claude", "commands"), join(testDir, ".cursor", "commands"));

      await runGenerate({ target: "claudecode,cursor", features: "commands", deleteFiles: true });

      expect(
        await readFileContent(join(testDir, ".claude", "commands", "claude-only.md")),
      ).toContain("Claude body.");
      expect(await fileExists(stalePath)).toBe(false);
      await expect(
        runGenerate({
          target: "claudecode,cursor",
          features: "commands",
          deleteFiles: true,
          check: true,
          env: { NODE_ENV: "e2e" },
        }),
      ).resolves.toMatchObject({ stdout: expect.stringContaining("All files are up to date") });
    },
  );
});

describe("E2E: commands on the skills surface", () => {
  const { getTestDir } = useTestDirectory();

  it.each([
    { target: "devin", skillsDir: join(".devin", "skills") },
    { target: "kimi-code", skillsDir: join(".kimi-code", "skills") },
  ])(
    "should keep $target command outputs when skills --delete removes orphan skills",
    async ({ target, skillsDir }) => {
      const testDir = getTestDir();

      await writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "my-command.md"),
        `---
description: "My command"
targets: ["*"]
---
Do the thing.
`,
      );
      await writeFileContent(
        join(testDir, ".rulesync", "skills", "my-skill", "SKILL.md"),
        `---
name: my-skill
description: "My skill"
targets: ["*"]
---
Skill body.
`,
      );
      // An orphan skill dir no rulesync source produces anymore.
      await writeFileContent(
        join(testDir, skillsDir, "orphan-skill", "SKILL.md"),
        "---\nname: orphan-skill\ndescription: stale\n---\nold\n",
      );

      await runGenerate({
        target,
        features: "commands,skills",
        deleteFiles: true,
        env: { NODE_ENV: "e2e" },
      });

      // The command-emitted SKILL.md survives the skills feature's orphan
      // deletion (isDirOwned protection), the real skill is written, and the
      // genuine orphan is cleaned up.
      expect(await readFileContent(join(testDir, skillsDir, "my-command", "SKILL.md"))).toContain(
        "Do the thing.",
      );
      expect(await readFileContent(join(testDir, skillsDir, "my-skill", "SKILL.md"))).toContain(
        "Skill body.",
      );
      await expect(
        readFileContent(join(testDir, skillsDir, "orphan-skill", "SKILL.md")),
      ).rejects.toThrow();
    },
  );

  it.each([
    { target: "devin", dir: ".devin", naming: "basename", own: "commit", other: "git-commit" },
    { target: "devin", dir: ".devin", naming: "path", own: "git-commit", other: "commit" },
    { target: "warp", dir: ".warp", naming: "path", own: "git-commit", other: "commit" },
    { target: "kimi-code", dir: ".kimi-code", naming: "path", own: "git-commit", other: "commit" },
    { target: "copilot", dir: ".github", naming: "basename", own: "commit", other: "git-commit" },
    { target: "copilot", dir: ".github", naming: "path", own: "git-commit", other: "commit" },
    { target: "codexcli", dir: ".agents", naming: "path", own: "git-commit", other: "commit" },
    { target: "zed", dir: ".agents", naming: "path", own: "git-commit", other: "commit" },
    {
      target: "antigravity-cli",
      dir: ".agents",
      naming: "path",
      own: "git-commit",
      other: "commit",
    },
  ])(
    "should tell a $target skill from a nested command written under $naming naming",
    async ({ target, dir, naming, own, other }) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ flattenedCommandNaming: naming }),
      );
      await writeFileContent(
        join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "git", "commit.md"),
        '---\ntargets: ["*"]\n---\nCommit.\n',
      );
      const skillSource = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, other);
      await writeFileContent(
        join(skillSource, "SKILL.md"),
        `---\nname: ${other}\ndescription: d\ntargets: ["*"]\n---\nMy skill.\n`,
      );
      const run = { target, features: "commands,skills", env: { NODE_ENV: "e2e" } };
      await runGenerate(run);
      const ownFile = join(testDir, dir, "skills", own, "SKILL.md");
      const otherFile = join(testDir, dir, "skills", other, "SKILL.md");
      expect(await fileExists(ownFile)).toBe(true);

      await writeFileContent(
        otherFile,
        (await readFileContent(otherFile)).replace("My skill.", "Edited."),
      );
      const { stderr } = await runImport({ ...run, features: "skills" });
      expect(stderr).not.toContain("belongs to the command");
      expect(await readFileContent(join(skillSource, "SKILL.md"))).toContain("Edited.");
      expect(await fileExists(join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, own))).toBe(false);

      await rm(skillSource, { recursive: true });
      await runGenerate({ ...run, features: "skills", deleteFiles: true });
      expect(await fileExists(otherFile)).toBe(false);
      expect(await fileExists(ownFile)).toBe(true);
    },
  );

  // `rulesync install` writes the commands of a declared source to `.curated/`.
  it.each([
    { target: "devin", skillsDir: join(".devin", "skills") },
    { target: "warp", skillsDir: join(".warp", "skills") },
    { target: "kimi-code", skillsDir: join(".kimi-code", "skills") },
  ])(
    "should keep $target outputs of curated commands when skills --delete runs",
    async ({ target, skillsDir }) => {
      const testDir = getTestDir();
      for (const [name, commandTarget] of [
        ["fetched", target],
        ["other-tool", "claudecode"],
      ]) {
        await writeFileContent(
          join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, `${name}.md`),
          `---\ntargets: ["${commandTarget}"]\n---\nDo the ${name} thing.\n`,
        );
      }
      // A curated command for another tool does not keep a stale directory.
      await writeFileContent(
        join(testDir, skillsDir, "other-tool", "SKILL.md"),
        "---\nname: other-tool\ndescription: stale\n---\nold\n",
      );

      await runGenerate({
        target,
        features: "commands,skills",
        deleteFiles: true,
        env: { NODE_ENV: "e2e" },
      });

      expect(await readFileContent(join(testDir, skillsDir, "fetched", "SKILL.md"))).toContain(
        "Do the fetched thing.",
      );
      expect(await fileExists(join(testDir, skillsDir, "other-tool"))).toBe(false);
    },
  );
});

describe("E2E: antigravity commands on the skills surface", () => {
  const { getTestDir } = useTestDirectory();

  const writeSources = async (testDir: string) => {
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "my-command.md"),
      `---
description: "My command"
targets: ["*"]
---
Do the thing.
`,
    );
    // A command and a skill with the same name: the skill wins.
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "shared-name.md"),
      `---
description: "Shadowed command"
targets: ["*"]
---
Command body.
`,
    );
    await writeFileContent(
      join(testDir, ".rulesync", "skills", "shared-name", "SKILL.md"),
      `---
name: shared-name
description: "Real skill"
targets: ["*"]
---
Skill body.
`,
    );
  };

  it("should migrate generated workflows to skills and keep them through every shared-root sweep", async () => {
    const testDir = getTestDir();
    await writeSources(testDir);
    // A workflow an earlier rulesync version generated, and an orphan skill.
    await writeFileContent(
      join(testDir, ".agents", "workflows", "my-command.md"),
      "---\ndescription: My command\n---\nold\n",
    );
    await writeFileContent(
      join(testDir, ".agents", "skills", "orphan-skill", "SKILL.md"),
      "---\nname: orphan-skill\ndescription: stale\n---\nold\n",
    );

    // `codexcli` sweeps the same `.agents/skills/` root.
    const target = "antigravity-ide,antigravity-cli,codexcli";
    await runGenerate({
      target,
      features: "commands,skills",
      deleteFiles: true,
      env: { NODE_ENV: "e2e" },
    });

    const commandSkill = await readFileContent(
      join(testDir, ".agents", "skills", "my-command", "SKILL.md"),
    );
    expect(commandSkill).toContain("name: my-command");
    expect(commandSkill).toContain("Do the thing.");
    expect(
      await readFileContent(join(testDir, ".agents", "skills", "shared-name", "SKILL.md")),
    ).toContain("Skill body.");
    expect(await fileExists(join(testDir, ".agents", "workflows", "my-command.md"))).toBe(false);
    expect(await fileExists(join(testDir, ".agents", "skills", "orphan-skill"))).toBe(false);

    await expect(
      runGenerate({
        target,
        features: "commands,skills",
        deleteFiles: true,
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).resolves.toMatchObject({ stdout: expect.stringContaining("All files are up to date") });
  });

  // `codexcli` shares the `.agents/skills/` tree without being an Antigravity
  // target, so only the shared ownership check protects the command there.
  it.each(["antigravity-ide", "codexcli"])(
    "should keep command skills when a skills-only %s run deletes orphan skills",
    async (skillsTarget) => {
      const testDir = getTestDir();
      await writeSources(testDir);

      await runGenerate({ target: "antigravity-ide", features: "commands,skills" });
      await runGenerate({
        target: skillsTarget,
        features: "skills",
        deleteFiles: true,
        env: { NODE_ENV: "e2e" },
      });

      expect(
        await readFileContent(join(testDir, ".agents", "skills", "my-command", "SKILL.md")),
      ).toContain("Do the thing.");
    },
  );

  it("should not import command skills as rulesync skills", async () => {
    const testDir = getTestDir();
    await writeSources(testDir);

    await runGenerate({ target: "antigravity-ide", features: "commands,skills" });
    await runImport({ target: "codexcli", features: "skills" });

    expect(await fileExists(join(testDir, ".rulesync", "skills", "my-command"))).toBe(false);
    expect(
      await readFileContent(join(testDir, ".rulesync", "skills", "shared-name", "SKILL.md")),
    ).toContain("Skill body.");
  });
});

describe("E2E: codexcli commands on the skills surface", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("should replace generated prompts with skills and leave hand-written files alone", async () => {
    const commandsDir = join(getProjectDir(), RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
    const homeDir = getHomeDir();
    const promptsDir = join(homeDir, ".codex", "prompts");
    const skillsDir = join(homeDir, ".agents", "skills");
    const content = "---\ndescription: Deploy\n---\nDeploy it.\n";
    await writeFileContent(join(commandsDir, "deploy.md"), content);
    await writeFileContent(join(commandsDir, "mine.md"), content);
    // What rulesync v55 wrote for the command, and a prompt the user wrote.
    await writeFileContent(join(promptsDir, "deploy.md"), content);
    await writeFileContent(join(promptsDir, "own.md"), "Own prompt.\n");
    const handWritten = "---\nname: mine\ndescription: Hand-written\n---\nMine.\n";
    await writeFileContent(join(skillsDir, "mine", "SKILL.md"), handWritten);

    const run = {
      target: "codexcli",
      features: "commands",
      global: true,
      deleteFiles: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    };
    await runGenerate(run);

    expect(await readFileContent(join(skillsDir, "deploy", "SKILL.md"))).toContain("Deploy it.");
    expect(await readFileContent(join(skillsDir, "deploy", "agents", "openai.yaml"))).toContain(
      "allow_implicit_invocation: false",
    );
    expect(await fileExists(join(promptsDir, "deploy.md"))).toBe(false);
    expect(await readFileContent(join(promptsDir, "own.md"))).toBe("Own prompt.\n");
    expect(await readFileContent(join(skillsDir, "mine", "SKILL.md"))).toBe(handWritten);
    await expect(runGenerate({ ...run, check: true })).resolves.toMatchObject({
      stdout: expect.stringContaining("All files are up to date"),
    });
  });

  it("should keep command skills when a skills-only run of another target deletes orphans", async () => {
    const projectDir = getProjectDir();
    const commandPath = join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md");
    const skillPath = join(projectDir, ".agents", "skills", "deploy", "SKILL.md");
    await writeFileContent(commandPath, "---\ntargets: [codexcli]\n---\nDeploy it.\n");
    await writeFileContent(
      join(projectDir, ".rulesync", "skills", "real", "SKILL.md"),
      "---\nname: real\ndescription: d\n---\nReal.\n",
    );
    await runGenerate({ target: "codexcli", features: "commands" });

    const sweep = { target: "agentsskills", features: "skills", deleteFiles: true };
    await runGenerate({ ...sweep, env: { NODE_ENV: "e2e" } });
    expect(await fileExists(skillPath)).toBe(true);

    await removeFile(commandPath);
    await runGenerate({ ...sweep, env: { NODE_ENV: "e2e" } });
    expect(await fileExists(skillPath)).toBe(false);
  });

  it("should import legacy global prompts once, not also as skills", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, ".codex", "prompts", "deploy.md"),
      "---\ndescription: Deploy\nargument-hint: '[env]'\n---\nDeploy it.\n",
    );
    const env = { HOME_DIR: homeDir };
    await runImport({ target: "codexcli", features: "commands", global: true, env });
    const imported = join(homeDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md");
    expect(await readFileContent(imported)).toContain("Deploy it.");
    expect(await readFileContent(imported)).toContain("argument-hint");

    await runGenerate({
      target: "codexcli",
      features: "commands",
      global: true,
      inputRoots: [join(homeDir, ".rulesync")],
      env,
    });
    expect(await fileExists(join(homeDir, ".agents", "skills", "deploy", "SKILL.md"))).toBe(true);
    const again = await runImport({
      target: "codexcli",
      features: "commands,skills",
      global: true,
      env: { ...env, NODE_ENV: "e2e" },
    });
    expect(await fileExists(join(homeDir, ".rulesync", "skills", "deploy"))).toBe(false);
    expect(again.stderr).toContain("every skill directory found (1) was generated from a command");
  });

  it("should import the skill of a missing command only once its marker is removed", async () => {
    const projectDir = getProjectDir();
    const commandPath = join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md");
    await writeFileContent(commandPath, "---\ntargets: [codexcli]\n---\nDeploy it.\n");
    await runGenerate({ target: "codexcli", features: "commands" });
    await removeFile(commandPath);
    const importSkills = () =>
      runImport({ target: "agentsskills", features: "skills", env: { NODE_ENV: "e2e" } });
    const importedPath = join(projectDir, ".rulesync", "skills", "deploy", "SKILL.md");

    expect((await importSkills()).stderr).toContain("whose source is missing here");
    expect(await fileExists(importedPath)).toBe(false);

    const sidecarPath = join(projectDir, ".agents", "skills", "deploy", "agents", "openai.yaml");
    const sidecar = await readFileContent(sidecarPath);
    await writeFileContent(sidecarPath, sidecar.slice(sidecar.indexOf("\n") + 1));
    await importSkills();
    expect(await readFileContent(importedPath)).toContain("disable-model-invocation: true");
  });
});

describe("E2E: copilot commands on the skills surface", () => {
  const { getTestDir } = useTestDirectory();

  const writeSources = async (testDir: string) => {
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "tools", "My_Command.md"),
      `---
description: "My command"
targets: ["*"]
copilot:
  argument-hint: "[target]"
---
Do the thing.
`,
    );
    // A command and a skill with the same name: the skill wins.
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "shared-name.md"),
      `---
description: "Shadowed command"
targets: ["*"]
---
Command body.
`,
    );
    await writeFileContent(
      join(testDir, ".rulesync", "skills", "shared-name", "SKILL.md"),
      `---
name: shared-name
description: "Real skill"
targets: ["*"]
---
Skill body.
`,
    );
  };

  it("should migrate generated prompt files to skills and keep them through every shared-root sweep", async () => {
    const testDir = getTestDir();
    await writeSources(testDir);
    // A prompt file an earlier rulesync version generated, and an orphan skill.
    await writeFileContent(
      join(testDir, ".github", "prompts", "my-command.prompt.md"),
      "---\ndescription: My command\n---\nold\n",
    );
    await writeFileContent(
      join(testDir, ".github", "skills", "orphan-skill", "SKILL.md"),
      "---\nname: orphan-skill\ndescription: stale\n---\nold\n",
    );

    // `copilotcli` sweeps the same `.github/skills/` root.
    const target = "copilot,copilotcli";
    await runGenerate({
      target,
      features: "commands,skills",
      deleteFiles: true,
      env: { NODE_ENV: "e2e" },
    });

    const commandSkill = await readFileContent(
      join(testDir, ".github", "skills", "my-command", "SKILL.md"),
    );
    expect(commandSkill).toContain("name: my-command");
    expect(commandSkill).toContain("disable-model-invocation: true");
    expect(commandSkill).toContain("argument-hint:");
    expect(commandSkill).toContain("Do the thing.");
    expect(
      await readFileContent(join(testDir, ".github", "skills", "shared-name", "SKILL.md")),
    ).toContain("Skill body.");
    expect(await fileExists(join(testDir, ".github", "prompts", "my-command.prompt.md"))).toBe(
      false,
    );
    expect(await fileExists(join(testDir, ".github", "skills", "orphan-skill"))).toBe(false);

    await expect(
      runGenerate({
        target,
        features: "commands,skills",
        deleteFiles: true,
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).resolves.toMatchObject({ stdout: expect.stringContaining("All files are up to date") });
  });

  it.each(["copilot", "copilotcli"])(
    "should keep command skills when a skills-only %s run deletes orphan skills",
    async (skillsTarget) => {
      const testDir = getTestDir();
      await writeSources(testDir);

      await runGenerate({ target: "copilot", features: "commands,skills" });
      await runGenerate({
        target: skillsTarget,
        features: "skills",
        deleteFiles: true,
        env: { NODE_ENV: "e2e" },
      });

      expect(
        await readFileContent(join(testDir, ".github", "skills", "my-command", "SKILL.md")),
      ).toContain("Do the thing.");
    },
  );

  it("should not import command skills as rulesync skills", async () => {
    const testDir = getTestDir();
    await writeSources(testDir);

    await runGenerate({ target: "copilot", features: "commands,skills" });
    await runImport({ target: "copilotcli", features: "skills" });

    expect(await fileExists(join(testDir, ".rulesync", "skills", "my-command"))).toBe(false);
    expect(
      await readFileContent(join(testDir, ".rulesync", "skills", "shared-name", "SKILL.md")),
    ).toContain("Skill body.");
  });
});

describe("E2E: commands (import)", () => {
  const { getTestDir } = useTestDirectory();

  it("should import Hermes project command specs into the RuleSync source directory", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".hermes", "rulesync", "commands", "review-pr.json"),
      JSON.stringify({
        slug: "review-pr",
        description: "Review a pull request",
        prompt: "Check the PR diff and provide feedback.",
      }),
    );

    await runImport({ target: "hermesagent", features: "commands" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
    );
    expect(importedContent).toContain("Review a pull request");
    expect(importedContent).toContain("Check the PR diff and provide feedback.");
  });

  it.each([
    { target: "claudecode", sourcePath: join(".claude", "commands", "review-pr.md") },
    { target: "cursor", sourcePath: join(".cursor", "commands", "review-pr.md") },
    { target: "augmentcode", sourcePath: join(".augment", "commands", "review-pr.md") },
    { target: "bob", sourcePath: join(".bob", "commands", "review-pr.md") },
    { target: "continue", sourcePath: join(".continue", "prompts", "review-pr.md") },
    { target: "commandcode", sourcePath: join(".commandcode", "commands", "review-pr.md") },
    { target: "crush", sourcePath: join(".crush", "commands", "review-pr.md") },
    { target: "qoder", sourcePath: join(".qoder", "commands", "review-pr.md") },
    { target: "trae", sourcePath: join(".trae", "commands", "review-pr.md") },
    { target: "copilot", sourcePath: join(".github", "prompts", "review-pr.prompt.md") },
    { target: "maki", sourcePath: join(".maki", "commands", "review-pr.md") },
    { target: "aiderdesk", sourcePath: join(".aider-desk", "commands", "review-pr.md") },
    { target: "mimocode", sourcePath: join(".mimocode", "commands", "review-pr.md") },
    { target: "omp", sourcePath: join(".omp", "commands", "review-pr.md") },
    { target: "gajaecode", sourcePath: join(".gjc", "commands", "review-pr.md") },
    { target: "opencode", sourcePath: join(".opencode", "commands", "review-pr.md") },
    { target: "opencodev1", sourcePath: join(".opencode", "commands", "review-pr.md") },
    { target: "cline", sourcePath: join(".clinerules", "workflows", "review-pr.md") },
    { target: "codebuddy", sourcePath: join(".codebuddy", "commands", "review-pr.md") },
    { target: "codewhale", sourcePath: join(".codewhale", "commands", "review-pr.md") },
    { target: "kilo", sourcePath: join(".kilo", "commands", "review-pr.md") },
    { target: "roo", sourcePath: join(".roo", "commands", "review-pr.md") },
    { target: "kiro", sourcePath: join(".kiro", "prompts", "review-pr.md") },
    { target: "antigravity-ide", sourcePath: join(".agents", "workflows", "review-pr.md") },
    { target: "antigravity-cli", sourcePath: join(".agents", "workflows", "review-pr.md") },
    { target: "junie", sourcePath: join(".junie", "commands", "review-pr.md") },
    { target: "pi", sourcePath: join(".pi", "prompts", "review-pr.md") },
    { target: "factorydroid", sourcePath: join(".factory", "commands", "review-pr.md") },
    { target: "freehand", sourcePath: join(".freehand", "commands", "review-pr.md") },
    { target: "gitlabduo", sourcePath: join(".agents", "commands", "review-pr.md") },
    { target: "grokbuild", sourcePath: join(".grok", "commands", "review-pr.md") },
    { target: "lettacode", sourcePath: join(".commands", "review-pr.md") },
    { target: "reasonix", sourcePath: join(".reasonix", "commands", "review-pr.md") },
    { target: "rovodev", sourcePath: join(".rovodev", "prompts", "review-pr.md") },
  ])("should import $target commands", async ({ target, sourcePath }) => {
    const testDir = getTestDir();

    const commandContent = `Review the PR diff and provide feedback.`;
    await writeFileContent(join(testDir, sourcePath), commandContent);

    await runImport({ target, features: "commands" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
    );
    expect(importedContent).toContain("Review the PR diff and provide feedback.");
  });

  it("should import tabnine commands (TOML)", async () => {
    const testDir = getTestDir();

    const commandToml = [
      'description = "Review a pull request"',
      'prompt = """',
      "Review the PR diff and provide feedback.",
      '"""',
    ].join("\n");
    await writeFileContent(
      join(testDir, ".tabnine", "agent", "commands", "review-pr.toml"),
      commandToml,
    );

    await runImport({ target: "tabnine", features: "commands" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
    );
    expect(importedContent).toContain("Review the PR diff and provide feedback.");
  });

  it("should import only the isCommand prompt templates of theia", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".prompts", "review-pr.prompttemplate"),
      [
        "---",
        "isCommand: true",
        "commandName: review-pr",
        "commandDescription: Review a pull request",
        "commandArgumentHint: <pr-number>",
        "---",
        "Review the PR diff of $ARGUMENTS and provide feedback.",
      ].join("\n"),
    );
    // A plain prompt fragment (an agent prompt override) is not a command.
    await writeFileContent(
      join(testDir, ".prompts", "universal-system.prompttemplate"),
      "You are a helpful assistant.",
    );

    await runImport({ target: "theia", features: "commands" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
    );
    expect(importedContent).toContain("description: Review a pull request");
    expect(importedContent).toContain("commandArgumentHint: <pr-number>");
    expect(importedContent).toContain("Review the PR diff of $ARGUMENTS and provide feedback.");
    expect(importedContent).not.toContain("isCommand");
    expect(
      await fileExists(join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "universal-system.md")),
    ).toBe(false);
  });

  it("should derive the description of a frontmatter-less junie command", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".junie", "commands", "deploy.md"),
      "# Deploy\n\nDeploy the app to staging and report the URL.\n",
    );

    await runImport({ target: "junie", features: "commands" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md"),
    );
    expect(importedContent).toContain("description: Deploy the app to staging and report the URL.");
    expect(importedContent).toContain("# Deploy");
  });

  it("should import goose commands (recipe YAML)", async () => {
    const testDir = getTestDir();

    const recipeContent = [
      "version: 1.0.0",
      "title: review-pr",
      "description: Review a pull request",
      "prompt: Review the PR diff and provide feedback.",
    ].join("\n");
    await writeFileContent(join(testDir, ".goose", "recipes", "review-pr.yaml"), recipeContent);

    await runImport({ target: "goose", features: "commands" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
    );
    expect(importedContent).toContain("Review the PR diff and provide feedback.");
  });
});

describe("E2E: commands (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("global matrix must cover every native global commands tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: CommandsProcessor,
      testedTargets: commandsGlobalTargets.map((e) => e.target),
      global: true,
    });
  });

  it("should generate and enable the Hermes native commands plugin", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\nroot: true\ndescription: "Review a pull request"\ntargets: ["hermesagent"]\n---\nReview it.\n',
    );

    await runGenerate({
      target: "hermesagent",
      features: "commands",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const plugin = await readFileContent(
      join(homeDir, getHermesagentGlobalDir(), "plugins", "rulesync-commands", "__init__.py"),
    );
    const config = await readFileContent(join(homeDir, getHermesagentGlobalDir(), "config.yaml"));
    expect(plugin).toContain("ctx.register_command(slug, handler, description)");
    expect(plugin).toContain('ctx.inject_message(message, role="user", session_key=session_key)');
    expect(plugin).toContain('Path(__file__).resolve().parents[2] / "rulesync" / "commands"');
    expect(plugin).not.toContain('Path.home() / ".hermes"');
    expect(config).toContain("- rulesync-commands");
  });

  it("should clean the owned Hermes commands plugin and disable it with --delete", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const commandPath = join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md");
    await writeFileContent(
      commandPath,
      '---\ndescription: "Review a pull request"\ntargets: ["hermesagent"]\n---\nReview it.\n',
    );
    await writeFileContent(
      join(homeDir, getHermesagentGlobalDir(), "config.yaml"),
      "plugins:\n  enabled:\n    - existing-plugin\n",
    );

    await runGenerate({
      target: "hermesagent",
      features: "commands",
      global: true,
      env: { HOME_DIR: homeDir },
    });
    await removeFile(commandPath);
    await runGenerate({
      target: "hermesagent",
      features: "commands",
      global: true,
      deleteFiles: true,
      env: { HOME_DIR: homeDir },
    });

    expect(
      await fileExists(
        join(homeDir, getHermesagentGlobalDir(), "plugins", "rulesync-commands", "__init__.py"),
      ),
    ).toBe(false);
    const config = await readFileContent(join(homeDir, getHermesagentGlobalDir(), "config.yaml"));
    expect(config).toContain("- existing-plugin");
    expect(config).not.toContain("rulesync-commands");
  });

  it.each(commandsGlobalTargets)(
    "should generate $target commands in home directory",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const commandContent = `---
root: true
description: "Review a pull request"
targets: ["*"]
---
Check the PR diff and provide feedback.
`;
      await writeFileContent(
        join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
        commandContent,
      );

      await runGenerate({
        target,
        features: "commands",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      expect(generatedContent).toContain("Check the PR diff and provide feedback.");
    },
  );

  // Targets that write commands as skills have no command files to import.
  it.each(commandsGlobalTargets.filter(({ outputPath }) => !outputPath.endsWith("SKILL.md")))(
    "should import $target commands into ~/.rulesync and keep them on generate --delete",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      const projectCommandPath = join(
        projectDir,
        RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
        "review-pr.md",
      );
      await writeFileContent(
        projectCommandPath,
        '---\ndescription: "Review a pull request"\ntargets: ["*"]\n---\nCheck the PR diff and provide feedback.\n',
      );
      await runGenerate({ target, features: "commands", global: true, env: { HOME_DIR: homeDir } });
      await removeFile(projectCommandPath);

      await runImport({ target, features: "commands", global: true, env: { HOME_DIR: homeDir } });

      // The test removed its own source above, so anything here came from the import.
      expect(await readdir(join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH))).toEqual([]);

      // Generate reads `.rulesync/` from the current directory, here the home directory.
      process.chdir(homeDir);
      await runGenerate({
        target,
        features: "commands",
        global: true,
        deleteFiles: true,
        env: { HOME_DIR: homeDir },
      });

      expect(await fileExists(join(homeDir, outputPath))).toBe(true);
    },
  );

  it("should index rovo prompts in ~/.rovo/prompts.yml", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\nroot: true\ndescription: "Review a pull request"\ntargets: ["rovo"]\n---\nCheck it.\n',
    );

    await runGenerate({
      target: "rovo",
      features: "commands",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const manifest = await readFileContent(join(homeDir, ".rovo", "prompts.yml"));
    expect(manifest).toContain("name: review-pr");
    expect(manifest).toContain("description: Review a pull request");
    expect(manifest).toContain("content_file: prompts/review-pr.md");
    expect(await fileExists(join(homeDir, ".rovodev", "prompts.yml"))).toBe(false);

    // A manifest that cannot be parsed is left alone, which is not up to date.
    const broken = "prompts: [broken";
    await writeFileContent(join(homeDir, ".rovo", "prompts.yml"), broken);
    await expect(
      runGenerate({
        target: "rovo",
        features: "commands",
        global: true,
        check: true,
        env: { HOME_DIR: homeDir },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(await readFileContent(join(homeDir, ".rovo", "prompts.yml"))).toBe(broken);
  });

  it("should keep global copilot command skills through a shared ~/.copilot/skills sweep and import", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\nroot: true\ndescription: "Review a pull request"\ntargets: ["copilot"]\n---\nReview it.\n',
    );
    await writeFileContent(
      join(homeDir, ".copilot", "skills", "orphan-skill", "SKILL.md"),
      "---\nname: orphan-skill\ndescription: stale\n---\nold\n",
    );

    // `copilotcli` sweeps the same `~/.copilot/skills/` root.
    await runGenerate({
      target: "copilot,copilotcli",
      features: "commands,skills",
      global: true,
      deleteFiles: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    const commandSkill = await readFileContent(
      join(homeDir, ".copilot", "skills", "review-pr", "SKILL.md"),
    );
    expect(commandSkill).toContain("name: review-pr");
    expect(commandSkill).toContain("disable-model-invocation: true");
    expect(commandSkill).toContain("Review it.");
    expect(await fileExists(join(homeDir, ".copilot", "skills", "orphan-skill"))).toBe(false);

    // A later run updates the command skill rulesync generated earlier.
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\nroot: true\ndescription: "Review a pull request"\ntargets: ["copilot"]\n---\nReview it again.\n',
    );
    await runGenerate({
      target: "copilot",
      features: "commands",
      global: true,
      env: { HOME_DIR: homeDir },
    });
    expect(
      await readFileContent(join(homeDir, ".copilot", "skills", "review-pr", "SKILL.md")),
    ).toContain("Review it again.");

    // A real personal skill written by hand after the run is imported; the
    // command skill is not.
    await writeFileContent(
      join(homeDir, ".copilot", "skills", "my-skill", "SKILL.md"),
      "---\nname: my-skill\ndescription: My own skill\n---\nHand-written body.\n",
    );
    await runImport({
      target: "copilot",
      features: "skills",
      global: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });
    // Global import writes into the home directory's `.rulesync/`.
    expect(await fileExists(join(homeDir, ".rulesync", "skills", "review-pr"))).toBe(false);
    expect(
      await readFileContent(join(homeDir, ".rulesync", "skills", "my-skill", "SKILL.md")),
    ).toContain("Hand-written body.");
  });

  it("should not overwrite a hand-written personal skill with a global copilot command", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\nroot: true\ndescription: "Review a pull request"\ntargets: ["copilot"]\n---\nReview it.\n',
    );
    const handWritten = "---\nname: review-pr\ndescription: My review skill\n---\nMine.\n";
    const skillPath = join(homeDir, ".copilot", "skills", "review-pr", "SKILL.md");
    await writeFileContent(skillPath, handWritten);

    const { stderr } = await runGenerate({
      target: "copilot",
      features: "commands",
      global: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    expect(await readFileContent(skillPath)).toBe(handWritten);
    expect(stderr).toContain("did not generate from a command");
  });

  it("should give file-specific recovery advice for a blocked global copilot command", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\ndescription: Review a pull request\ntargets: ["copilot"]\n---\nReview it.\n',
    );
    const filePath = join(homeDir, ".copilot", "skills", "review-pr");
    await writeFileContent(filePath, "Personal content.\n");

    const { stderr } = await runGenerate({
      target: "copilot",
      features: "commands,skills",
      deleteFiles: true,
      global: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    expect(await readFileContent(filePath)).toBe("Personal content.\n");
    // Only the warning line itself is checked for skill advice, so another
    // warning of the same run that mentions importing or --delete does not
    // count against it.
    const warning = stderr.split("\n").find((line) => line.includes("is not a skill directory"));
    expect(warning).toBeDefined();
    expect(warning).toContain("rename the command or move the file");
    expect(warning).not.toContain("import");
    expect(warning).not.toContain("--delete");
  });

  it("should warn that a blocked global copilot command does not protect a skill from deletion", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\ndescription: Review a pull request\ntargets: ["copilot"]\n---\nReview it.\n',
    );
    const skillPath = join(homeDir, ".copilot", "skills", "review-pr", "SKILL.md");
    await writeFileContent(
      skillPath,
      "---\nname: review-pr\ndescription: Personal review\n---\nPersonal content.\n",
    );

    const { stderr } = await runGenerate({
      target: "copilot",
      features: "commands,skills",
      deleteFiles: true,
      global: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    expect(await fileExists(skillPath)).toBe(false);
    expect(stderr).toContain("a skills --delete run can still remove this directory as an orphan");
    expect(stderr).toContain(
      'To keep it, import the skill before running --delete, or set "preserveUnownedSkills": true',
    );
  });

  it("should keep a hand-written personal skill blocking a global copilot command under --delete with preserveUnownedSkills", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnownedSkills: true }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\ndescription: Review a pull request\ntargets: ["copilot"]\n---\nReview it.\n',
    );
    const handWritten =
      "---\nname: review-pr\ndescription: Personal review\n---\nPersonal content.\n";
    const skillPath = join(homeDir, ".copilot", "skills", "review-pr", "SKILL.md");
    await writeFileContent(skillPath, handWritten);

    const { stderr } = await runGenerate({
      target: "copilot",
      features: "commands,skills",
      deleteFiles: true,
      global: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    expect(stderr).toContain("did not generate from a command");
    expect(await readFileContent(skillPath)).toBe(handWritten);
  });

  it("should let an imported hand-written personal skill win over a same-named global copilot command", async () => {
    const homeDir = getHomeDir();
    // Global import writes into the home directory's `.rulesync/`, so run
    // from there, as a user keeping their global sources in `~` would.
    process.chdir(homeDir);
    await writeFileContent(
      join(homeDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review.md"),
      '---\nroot: true\ndescription: "Review"\ntargets: ["copilot"]\n---\nCommand body.\n',
    );
    const handWritten = "---\nname: review\ndescription: My review skill\n---\nMine.\n";
    const skillPath = join(homeDir, ".copilot", "skills", "review", "SKILL.md");
    await writeFileContent(skillPath, handWritten);
    const env = { HOME_DIR: homeDir, NODE_ENV: "e2e" };

    const first = await runGenerate({ target: "copilot", features: "commands", global: true, env });
    expect(first.stderr).toContain("did not generate from a command");
    expect(await readFileContent(skillPath)).toBe(handWritten);

    await runImport({ target: "copilot", features: "skills", global: true, env });
    expect(
      await readFileContent(join(homeDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md")),
    ).toContain("Mine.");

    const second = await runGenerate({
      target: "copilot",
      features: "commands",
      global: true,
      env,
    });
    expect(second.stderr).not.toContain("did not generate from a command");
    expect(second.stderr).toContain("takes precedence");
    expect(await readFileContent(skillPath)).toBe(handWritten);
  });

  it("should import antigravity-ide global workflows from the 2.0 and pre-2.0 directories", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, ".gemini", "config", "workflows", "review-pr.md"),
      "---\ndescription: Review a pull request\n---\nCurrent global workflow body\n",
    );
    await writeFileContent(
      join(homeDir, ".gemini", "antigravity", "global_workflows", "review-pr.md"),
      "---\ndescription: Old duplicate\n---\nShadowed workflow body\n",
    );
    await writeFileContent(
      join(homeDir, ".gemini", "antigravity", "global_workflows", "deploy.md"),
      "---\ndescription: Deploy\n---\nPre-2.0 global workflow body\n",
    );

    await runImport({
      target: "antigravity-ide",
      features: "commands",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const reviewPr = await readFileContent(
      join(homeDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
    );
    expect(reviewPr).toContain("Current global workflow body");
    expect(reviewPr).not.toContain("Shadowed workflow body");
    const deploy = await readFileContent(
      join(homeDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "deploy.md"),
    );
    expect(deploy).toContain("Pre-2.0 global workflow body");
  });

  it("should sweep only the 2.0 antigravity-ide global workflows directory with --delete", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      '---\nroot: true\ndescription: "Review a pull request"\ntargets: ["*"]\n---\nReview it.\n',
    );
    const currentWorkflow = join(homeDir, ".gemini", "config", "workflows", "orphan.md");
    const preV2Workflow = join(homeDir, ".gemini", "antigravity", "global_workflows", "orphan.md");
    await writeFileContent(currentWorkflow, "---\ndescription: Orphan\n---\nOrphan\n");
    await writeFileContent(preV2Workflow, "---\ndescription: Orphan\n---\nOrphan\n");

    await runGenerate({
      target: "antigravity-ide",
      features: "commands",
      global: true,
      deleteFiles: true,
      env: { HOME_DIR: homeDir },
    });

    expect(await fileExists(currentWorkflow)).toBe(false);
    expect(await fileExists(preV2Workflow)).toBe(true);
    expect(
      await fileExists(join(homeDir, ".gemini", "config", "skills", "review-pr", "SKILL.md")),
    ).toBe(true);
  });

  it("should ignore non-root commands in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // Setup: Create a root command and a non-root command
    const rootCommandContent = `---
root: true
description: "Root command"
targets: ["*"]
---
Root command body
`;
    const nonRootCommandContent = `---
description: "Non-root command"
targets: ["*"]
---
Non-root command body
`;
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md"),
      rootCommandContent,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "extra.md"),
      nonRootCommandContent,
    );

    // Execute: Generate commands in global mode
    await runGenerate({
      target: "claudecode",
      features: "commands",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Verify: root command content is present, non-root command content is absent
    const generatedContent = await readFileContent(
      join(homeDir, ".claude", "commands", "review-pr.md"),
    );
    expect(generatedContent).toContain("Root command body");
    expect(generatedContent).not.toContain("Non-root command body");
  });
});
