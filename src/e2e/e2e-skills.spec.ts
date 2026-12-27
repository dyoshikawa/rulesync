import { lstat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { makiGlobalConfigDir } from "../constants/maki-paths.js";
import { openbitfunGlobalSkillsDir } from "../constants/openbitfun-paths.js";
import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  ensureDir,
  fileExists,
  readFileContent,
  removeDirectory,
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

// One SKILL.md per tool skill directory.
const skillsGenerateTargets = [
  {
    target: "augmentcode",
    outputPath: join(".augment", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "bob",
    outputPath: join(".bob", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "tabnine",
    outputPath: join(".tabnine", "agent", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "cortexcode",
    outputPath: join(".cortex", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "codewhale",
    outputPath: join(".codewhale", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "commandcode",
    outputPath: join(".commandcode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "qoder",
    outputPath: join(".qoder", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "qodercn",
    outputPath: join(".qoder", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "xum",
    outputPath: join(".xum", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "jcode",
    outputPath: join(".jcode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "openbitfun",
    outputPath: join(".openbitfun", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "bb",
    outputPath: join(".bb", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "androidstudio",
    outputPath: join(".android-studio", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "continue",
    outputPath: join(".continue", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "claudecode",
    outputPath: join(".claude", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "claudecode-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "augmentcode-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "zcode-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "vibe-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "copilotcli-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "commandcode-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "codexcli-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "gitlabduo-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "devin-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kimi-code-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "cursor",
    outputPath: join(".cursor", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "trae",
    outputPath: join(".trae", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "codexcli",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "musecode",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "grokbuild",
    outputPath: join(".grok", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "goose",
    outputPath: join(".goose", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "hermesagent",
    outputPath: join(".hermes", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "qwencode",
    outputPath: join(".qwen", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "copilot",
    outputPath: join(".github", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "copilotcli",
    outputPath: join(".github", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "deepagents",
    outputPath: join(".deepagents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "cline",
    outputPath: join(".cline", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "codebuddy",
    outputPath: join(".codebuddy", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "crush",
    outputPath: join(".crush", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kilo",
    outputPath: join(".kilo", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kimi-code",
    outputPath: join(".kimi-code", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "roo",
    outputPath: join(".roo", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "zoocode",
    outputPath: join(".roo", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "rovodev",
    outputPath: join(".rovodev", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "devin",
    outputPath: join(".devin", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "warpfactory",
    outputPath: join("factory", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "warp",
    outputPath: join(".warp", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kiro",
    outputPath: join(".kiro", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "antigravity-ide",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "antigravity-plugin",
    outputPath: join("skills", "test-skill", "SKILL.md"),
  },
  {
    target: "antigravity-cli",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "junie",
    outputPath: join(".junie", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "replit",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "agentsskills",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "aiassistant",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "theia",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "amp",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "lettacode",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "gitlabduo",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "takt",
    outputPath: join(".takt", "facets", "knowledge", "test-skill.md"),
  },
  {
    target: "pi",
    outputPath: join(".pi", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "zed",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "factorydroid",
    outputPath: join(".factory", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "vibe",
    outputPath: join(".vibe", "skills", "test-skill", "SKILL.md"),
  },
  { target: "kimchi", outputPath: join(".agents", "skills", "test-skill", "SKILL.md") },
  { target: "maki", outputPath: join(".maki", "skills", "test-skill", "SKILL.md") },
  { target: "aiderdesk", outputPath: join(".aider-desk", "skills", "test-skill", "SKILL.md") },
  {
    target: "mimocode",
    outputPath: join(".mimocode", "skills", "test-skill", "SKILL.md"),
  },
  { target: "omp", outputPath: join(".omp", "skills", "test-skill", "SKILL.md") },
  { target: "gajaecode", outputPath: join(".gjc", "skills", "test-skill", "SKILL.md") },
  {
    target: "opencode",
    outputPath: join(".opencode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "opencodev1",
    outputPath: join(".opencode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kiro-cli",
    outputPath: join(".kiro", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kiro-ide",
    outputPath: join(".kiro", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "reasonix",
    outputPath: join(".reasonix", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "zcode",
    outputPath: join(".zcode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "dsh",
    outputPath: join(".dsh", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "pool",
    outputPath: join(".poolside", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "openclaw",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "deepcode",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
] as const;

describe("E2E: skills", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native skills tool target", () => {
    // agentsmd is a simulated-only target (excluded from native getToolTargets),
    // so it is exercised by the dedicated simulated-skills matrix instead.
    assertGenerateMatrixCoversTargets({
      processor: SkillsProcessor,
      testedTargets: skillsGenerateTargets.map((e) => e.target),
    });
  });

  it.each(skillsGenerateTargets)(
    "should generate $target skills",
    async ({ target, outputPath }) => {
      const testDir = getTestDir();

      const skillContent = `---
name: test-skill
description: "A test skill for E2E testing"
targets: ["*"]
---
This is the test skill body content.
`;
      await writeFileContent(
        join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
        skillContent,
      );

      await runGenerate({ target, features: "skills" });

      const generatedContent = await readFileContent(join(testDir, outputPath));
      expect(generatedContent).toContain("test skill body content");
    },
  );

  // theia and agentsskills write the same `.agents/skills/` file, so the result
  // must not depend on which of them runs last.
  it.each(["agentsskills,theia", "theia,agentsskills"])(
    "should write the same shared skill for targets %s",
    async (targets) => {
      const testDir = getTestDir();

      await writeFileContent(
        join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
        `---
name: test-skill
description: "A test skill for E2E testing"
targets: ["*"]
license: MIT
compatibility: Requires git
metadata:
  author: me
---
Body.
`,
      );

      await runGenerate({ target: "agentsskills", features: "skills" });
      const expected = await readFileContent(
        join(testDir, ".agents", "skills", "test-skill", "SKILL.md"),
      );
      expect(expected).toContain("license: MIT");

      await runGenerate({ target: targets, features: "skills" });
      expect(
        await readFileContent(join(testDir, ".agents", "skills", "test-skill", "SKILL.md")),
      ).toBe(expected);
    },
  );

  // The Agent Skills spec types `allowed-tools` as a space-separated string,
  // `compatibility` as a string and `metadata` as a string→string map, so the
  // legacy rulesync list/object/number spellings must not reach the file.
  // https://agentskills.io/specification
  it("should write spec-conformant scalar frontmatter for agentsskills", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
      `---
name: test-skill
description: "A test skill for E2E testing"
targets: ["*"]
agentsskills:
  allowed-tools: ["Read", "Bash(git:*)"]
  compatibility:
    runtime: node
  metadata:
    version: 1
---
This is the test skill body content.
`,
    );

    await runGenerate({ target: "agentsskills", features: "skills" });

    const generatedContent = await readFileContent(
      join(testDir, ".agents", "skills", "test-skill", "SKILL.md"),
    );
    expect(generatedContent).toContain("allowed-tools: Read Bash(git:*)");
    expect(generatedContent).toContain("compatibility: 'runtime: node'");
    expect(generatedContent).toContain("version: '1'");
    expect(generatedContent).not.toContain("- Read");
  });

  // The root-level Agent Skills standard fields are shared defaults for every
  // target that models them, so a root-authored value must go through the same
  // spec normalization as an `agentsskills:` section value.
  it("should write root-level compatibility/metadata in spec-conformant scalar form for agentsskills", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
      `---
name: test-skill
description: "A test skill for E2E testing"
targets: ["*"]
license: MIT
compatibility:
  runtime: node
metadata:
  version: 1
---
This is the test skill body content.
`,
    );

    await runGenerate({ target: "agentsskills", features: "skills" });

    const generatedContent = await readFileContent(
      join(testDir, ".agents", "skills", "test-skill", "SKILL.md"),
    );
    expect(generatedContent).toContain("license: MIT");
    expect(generatedContent).toContain("compatibility: 'runtime: node'");
    expect(generatedContent).toContain("version: '1'");
    expect(generatedContent).not.toContain("  runtime: node");
  });

  it.each([
    {
      target: "agentsmd",
      outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
    },
  ])("should generate $target simulated skills", async ({ target, outputPath }) => {
    const testDir = getTestDir();

    const skillContent = `---
name: test-skill
description: "A test skill for E2E testing"
targets: ["*"]
---
This is the test skill body content.
`;
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
      skillContent,
    );

    await runGenerate({ target, features: "skills", simulateSkills: true });

    const generatedContent = await readFileContent(join(testDir, outputPath));
    expect(generatedContent).toContain("test skill body content");
  });

  it.each([
    { target: "claudecode", orphanPath: join(".claude", "skills", "orphan-skill", "SKILL.md") },
    { target: "bob", orphanPath: join(".bob", "skills", "orphan-skill", "SKILL.md") },
    {
      target: "tabnine",
      orphanPath: join(".tabnine", "agent", "skills", "orphan-skill", "SKILL.md"),
    },
    { target: "cortexcode", orphanPath: join(".cortex", "skills", "orphan-skill", "SKILL.md") },
    { target: "codewhale", orphanPath: join(".codewhale", "skills", "orphan-skill", "SKILL.md") },
    {
      target: "commandcode",
      orphanPath: join(".commandcode", "skills", "orphan-skill", "SKILL.md"),
    },
    { target: "qoder", orphanPath: join(".qoder", "skills", "orphan-skill", "SKILL.md") },
    { target: "xum", orphanPath: join(".xum", "skills", "orphan-skill", "SKILL.md") },
    { target: "jcode", orphanPath: join(".jcode", "skills", "orphan-skill", "SKILL.md") },
    { target: "maki", orphanPath: join(".maki", "skills", "orphan-skill", "SKILL.md") },
    { target: "aiderdesk", orphanPath: join(".aider-desk", "skills", "orphan-skill", "SKILL.md") },
    { target: "openbitfun", orphanPath: join(".openbitfun", "skills", "orphan-skill", "SKILL.md") },
    { target: "bb", orphanPath: join(".bb", "skills", "orphan-skill", "SKILL.md") },
    {
      target: "androidstudio",
      orphanPath: join(".android-studio", "skills", "orphan-skill", "SKILL.md"),
    },
    { target: "continue", orphanPath: join(".continue", "skills", "orphan-skill", "SKILL.md") },
    { target: "cursor", orphanPath: join(".cursor", "skills", "orphan-skill", "SKILL.md") },
    { target: "trae", orphanPath: join(".trae", "skills", "orphan-skill", "SKILL.md") },
    { target: "codexcli", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
    { target: "lettacode", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
    { target: "copilot", orphanPath: join(".github", "skills", "orphan-skill", "SKILL.md") },
    { target: "deepagents", orphanPath: join(".deepagents", "skills", "orphan-skill", "SKILL.md") },
    { target: "cline", orphanPath: join(".cline", "skills", "orphan-skill", "SKILL.md") },
    {
      target: "codebuddy",
      orphanPath: join(".codebuddy", "skills", "orphan-skill", "SKILL.md"),
    },
    { target: "crush", orphanPath: join(".crush", "skills", "orphan-skill", "SKILL.md") },
    { target: "kilo", orphanPath: join(".kilo", "skills", "orphan-skill", "SKILL.md") },
    { target: "roo", orphanPath: join(".roo", "skills", "orphan-skill", "SKILL.md") },
    { target: "rovodev", orphanPath: join(".rovodev", "skills", "orphan-skill", "SKILL.md") },
    { target: "devin", orphanPath: join(".devin", "skills", "orphan-skill", "SKILL.md") },
    { target: "warp", orphanPath: join(".warp", "skills", "orphan-skill", "SKILL.md") },
    { target: "kiro", orphanPath: join(".kiro", "skills", "orphan-skill", "SKILL.md") },
    {
      target: "antigravity-ide",
      orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md"),
    },
    {
      target: "antigravity-cli",
      orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md"),
    },
    { target: "junie", orphanPath: join(".junie", "skills", "orphan-skill", "SKILL.md") },
    { target: "replit", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
    { target: "agentsskills", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
    { target: "aiassistant", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
    { target: "theia", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
    { target: "pi", orphanPath: join(".pi", "skills", "orphan-skill", "SKILL.md") },
    { target: "zed", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
    { target: "factorydroid", orphanPath: join(".factory", "skills", "orphan-skill", "SKILL.md") },
    { target: "vibe", orphanPath: join(".vibe", "skills", "orphan-skill", "SKILL.md") },
    { target: "openclaw", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
    { target: "deepcode", orphanPath: join(".agents", "skills", "orphan-skill", "SKILL.md") },
  ])(
    "should fail in check mode when delete would remove an orphan $target skill file",
    async ({ target, orphanPath }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
      await writeFileContent(join(testDir, orphanPath), "# orphan\n");

      await expect(
        runGenerate({
          target,
          features: "skills",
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

  it("should never sweep hand-authored gitlabduo skills from the import-only root skills directory", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
      `---
name: test-skill
description: "A test skill for E2E testing"
targets: ["*"]
---
This is the test skill body content.
`,
    );
    const handAuthoredPath = join(testDir, "skills", "hand-authored", "SKILL.md");
    await writeFileContent(handAuthoredPath, "# hand-authored\n");

    await runGenerate({ target: "gitlabduo", features: "skills", deleteFiles: true });

    expect(
      await readFileContent(join(testDir, ".agents", "skills", "test-skill", "SKILL.md")),
    ).toContain("test skill body content");
    expect(await readFileContent(handAuthoredPath)).toBe("# hand-authored\n");
  });
});

describe("E2E: skills (import)", () => {
  const { getTestDir } = useTestDirectory();

  it.each([
    { target: "claudecode", sourcePath: join(".claude", "skills", "test-skill", "SKILL.md") },
    { target: "bob", sourcePath: join(".bob", "skills", "test-skill", "SKILL.md") },
    {
      target: "tabnine",
      sourcePath: join(".tabnine", "agent", "skills", "test-skill", "SKILL.md"),
    },
    { target: "cortexcode", sourcePath: join(".cortex", "skills", "test-skill", "SKILL.md") },
    { target: "codewhale", sourcePath: join(".codewhale", "skills", "test-skill", "SKILL.md") },
    {
      target: "commandcode",
      sourcePath: join(".commandcode", "skills", "test-skill", "SKILL.md"),
    },
    { target: "qoder", sourcePath: join(".qoder", "skills", "test-skill", "SKILL.md") },
    { target: "xum", sourcePath: join(".xum", "skills", "test-skill", "SKILL.md") },
    { target: "jcode", sourcePath: join(".jcode", "skills", "test-skill", "SKILL.md") },
    { target: "openbitfun", sourcePath: join(".openbitfun", "skills", "test-skill", "SKILL.md") },
    { target: "bb", sourcePath: join(".bb", "skills", "test-skill", "SKILL.md") },
    {
      target: "androidstudio",
      sourcePath: join(".android-studio", "skills", "test-skill", "SKILL.md"),
    },
    { target: "continue", sourcePath: join(".continue", "skills", "test-skill", "SKILL.md") },
    { target: "cursor", sourcePath: join(".cursor", "skills", "test-skill", "SKILL.md") },
    { target: "trae", sourcePath: join(".trae", "skills", "test-skill", "SKILL.md") },
    { target: "codexcli", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "lettacode", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "gitlabduo", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "hermesagent", sourcePath: join(".hermes", "skills", "test-skill", "SKILL.md") },
    // GitLab Duo also reads the project-root `skills/`, imported but never written.
    { target: "gitlabduo", sourcePath: join("skills", "test-skill", "SKILL.md") },
    { target: "copilot", sourcePath: join(".github", "skills", "test-skill", "SKILL.md") },
    { target: "kimchi", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "maki", sourcePath: join(".maki", "skills", "test-skill", "SKILL.md") },
    { target: "aiderdesk", sourcePath: join(".aider-desk", "skills", "test-skill", "SKILL.md") },
    { target: "mimocode", sourcePath: join(".mimocode", "skill", "test-skill", "SKILL.md") },
    { target: "omp", sourcePath: join(".omp", "skills", "test-skill", "SKILL.md") },
    { target: "gajaecode", sourcePath: join(".gjc", "skills", "test-skill", "SKILL.md") },
    { target: "opencode", sourcePath: join(".opencode", "skill", "test-skill", "SKILL.md") },
    { target: "opencodev1", sourcePath: join(".opencode", "skill", "test-skill", "SKILL.md") },
    { target: "deepagents", sourcePath: join(".deepagents", "skills", "test-skill", "SKILL.md") },
    { target: "cline", sourcePath: join(".cline", "skills", "test-skill", "SKILL.md") },
    { target: "codebuddy", sourcePath: join(".codebuddy", "skills", "test-skill", "SKILL.md") },
    // CodeBuddy Code also reads the shared `.agents/skills/`, imported but never written.
    { target: "codebuddy", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "crush", sourcePath: join(".crush", "skills", "test-skill", "SKILL.md") },
    { target: "kilo", sourcePath: join(".kilo", "skills", "test-skill", "SKILL.md") },
    {
      target: "kimi-code",
      sourcePath: join(".kimi-code", "skills", "test-skill", "SKILL.md"),
    },
    { target: "roo", sourcePath: join(".roo", "skills", "test-skill", "SKILL.md") },
    { target: "rovodev", sourcePath: join(".rovodev", "skills", "test-skill", "SKILL.md") },
    { target: "devin", sourcePath: join(".devin", "skills", "test-skill", "SKILL.md") },
    { target: "warp", sourcePath: join(".warp", "skills", "test-skill", "SKILL.md") },
    { target: "warpfactory", sourcePath: join("factory", "skills", "test-skill", "SKILL.md") },
    { target: "kiro", sourcePath: join(".kiro", "skills", "test-skill", "SKILL.md") },
    { target: "antigravity-ide", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "antigravity-cli", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "junie", sourcePath: join(".junie", "skills", "test-skill", "SKILL.md") },
    { target: "aiassistant", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "theia", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "replit", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "pi", sourcePath: join(".pi", "skills", "test-skill", "SKILL.md") },
    { target: "zed", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "factorydroid", sourcePath: join(".factory", "skills", "test-skill", "SKILL.md") },
    { target: "vibe", sourcePath: join(".vibe", "skills", "test-skill", "SKILL.md") },
    { target: "dsh", sourcePath: join(".dsh", "skills", "test-skill", "SKILL.md") },
    { target: "pool", sourcePath: join(".poolside", "skills", "test-skill", "SKILL.md") },
    { target: "openclaw", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
    { target: "deepcode", sourcePath: join(".agents", "skills", "test-skill", "SKILL.md") },
  ])("should import $target skills", async ({ target, sourcePath }) => {
    const testDir = getTestDir();

    const skillContent = `---
name: test-skill
description: "A test skill for E2E testing"
---
This is the test skill body content.`;
    await writeFileContent(join(testDir, sourcePath), skillContent);

    await runImport({ target, features: "skills" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
    );
    expect(importedContent).toContain("test skill body content");
  });

  it.skipIf(process.platform === "win32")(
    "should keep a shared skill linked into .rulesync/skills working through an import",
    async () => {
      // The documented shared-skill setup: `.rulesync/skills/shared` links to a
      // directory outside the project. Antigravity's import reads it to tell the
      // skill from a command of the same name, and must not refuse it.
      const testDir = getTestDir();
      const outside = await setupTestDirectory();
      try {
        const sharedSkill = [
          "---",
          "name: shared",
          'description: "A shared skill"',
          'targets: ["*"]',
          "---",
          "Shared skill body.",
        ].join("\n");
        await writeFileContent(join(outside.testDir, "shared-skill", "SKILL.md"), sharedSkill);
        await ensureDir(join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH));
        await symlink(
          join(outside.testDir, "shared-skill"),
          join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "shared"),
          "dir",
        );
        await writeFileContent(
          join(testDir, ".rulesync", "commands", "shared.md"),
          ["---", 'description: "A command of the same name"', "---", "Command body."].join("\n"),
        );
        await runGenerate({ target: "antigravity-ide", features: "skills,commands" });
        const generatedPath = join(testDir, ".agents", "skills", "shared", "SKILL.md");
        expect(await readFileContent(generatedPath)).toContain("Shared skill body.");

        // Out of the test environment, so the CLI prints its warnings.
        const { stdout, stderr } = await runImport({
          target: "antigravity-ide",
          features: "skills",
          env: { NODE_ENV: "e2e" },
        });

        // The skill is read as a source, and import (as fetch) still does not
        // write the tool's copy back through the link.
        expect(`${stdout}${stderr}`).not.toContain("Not reading");
        expect(stderr).toMatch(/Refusing to write ".*shared"/);
        const linkPath = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "shared");
        expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
        expect(await readFileContent(join(outside.testDir, "shared-skill", "SKILL.md"))).toBe(
          sharedSkill,
        );
        await runGenerate({ target: "antigravity-ide", features: "skills,commands" });
        expect(await readFileContent(generatedPath)).toContain("Shared skill body.");
      } finally {
        await outside.cleanup();
      }
    },
  );

  it("should import a claudecode skill with a YAML-list argument-hint and keep going past a broken one", async () => {
    // Regression for a skill written the way the Claude Code docs show it
    // (`argument-hint: [issue-number]`, a YAML list) aborting the whole
    // `--features "*"` import, and for one unparseable SKILL.md dropping every
    // feature imported after skills (hooks, permissions).
    const testDir = getTestDir();

    await writeFileContent(join(testDir, "CLAUDE.md"), "# Project\n");
    await writeFileContent(
      join(testDir, ".claude", "skills", "fix-issue", "SKILL.md"),
      `---
name: fix-issue
description: Fix a GitHub issue
argument-hint: [issue-number]
---
Fix issue $ARGUMENTS.`,
    );
    await writeFileContent(
      join(testDir, ".claude", "skills", "broken", "SKILL.md"),
      `---
name: broken
description: Broken skill
argument-hint: [filename] [format]
---
Body`,
    );
    await writeFileContent(
      join(testDir, ".claude", "settings.json"),
      JSON.stringify({
        permissions: { allow: ["Bash(git status)"] },
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo check" }] }],
        },
      }),
    );

    // NODE_ENV=test silences the logger; the skip warning is part of the contract.
    const { stdout, stderr } = await runImport({
      target: "claudecode",
      features: "*",
      env: { NODE_ENV: "e2e" },
    });

    const importedSkill = await readFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "fix-issue", "SKILL.md"),
    );
    expect(importedSkill).toContain("argument-hint: '[issue-number]'");
    expect(
      await fileExists(join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "broken", "SKILL.md")),
    ).toBe(false);
    expect(`${stdout}${stderr}`).toContain(join(".claude", "skills", "broken"));
    expect(await fileExists(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH))).toBe(true);
    expect(await fileExists(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH))).toBe(true);
  });

  it("should import vibe skills from the .agents/skills fallback root", async () => {
    const testDir = getTestDir();

    const skillContent = `---
name: fallback-skill
description: "A fallback Vibe skill"
---
This is the fallback skill body content.`;
    await writeFileContent(
      join(testDir, ".agents", "skills", "fallback-skill", "SKILL.md"),
      skillContent,
    );

    await runImport({ target: "vibe", features: "skills" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "fallback-skill", "SKILL.md"),
    );
    expect(importedContent).toContain("fallback skill body content");
  });

  it("should import Kimi flat and shared skills with Kimi-specific precedence", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".kimi-code", "skills", "review.md"),
      "Primary flat skill description\n\nPrimary flat skill body.",
    );
    await writeFileContent(
      join(testDir, ".agents", "skills", "review", "SKILL.md"),
      [
        "---",
        "name: review",
        'description: "Lower-precedence shared skill"',
        "---",
        "Shared duplicate body.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".agents", "skills", "shared", "SKILL.md"),
      [
        "---",
        "name: shared",
        'description: "Shared Agent Skill"',
        "---",
        "Shared-only skill body.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".kimi-code", "skills", "primary", "SKILL.md"),
      [
        "---",
        "name: Logical-Review",
        'description: "Directory-form logical skill"',
        "---",
        "Primary directory-form logical skill.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".kimi-code", "skills", "alternate.md"),
      [
        "---",
        "name: logical-review",
        'description: "Flat logical duplicate"',
        "---",
        "This flat logical duplicate must lose.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".agents", "skills", "different-path", "SKILL.md"),
      [
        "---",
        "name: LOGICAL-REVIEW",
        'description: "Shared logical duplicate"',
        "---",
        "This shared logical duplicate must lose.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".kimi-code", "skills", "collision", "SKILL.md"),
      [
        "---",
        "name: directory-logical",
        'description: "Directory collision skill"',
        "---",
        "Directory collision body.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".kimi-code", "skills", "collision.md"),
      [
        "---",
        "name: flat-logical",
        'description: "Flat collision skill"',
        "---",
        "Flat collision body.",
      ].join("\n"),
    );

    await runImport({ target: "kimi-code", features: "skills" });

    const review = await readFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md"),
    );
    expect(review).toContain("name: review");
    expect(review).toContain("description: Primary flat skill description");
    expect(review).toContain("Primary flat skill body");
    expect(review).not.toContain("Shared duplicate body");
    expect(
      await readFileContent(join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "shared", "SKILL.md")),
    ).toContain("Shared-only skill body");
    const logicalReview = await readFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "logical-review", "SKILL.md"),
    );
    expect(logicalReview).toContain("Primary directory-form logical skill");
    expect(logicalReview).not.toContain("logical duplicate must lose");
    expect(
      await fileExists(join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "alternate", "SKILL.md")),
    ).toBe(false);
    expect(
      await fileExists(
        join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "different-path", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      await readFileContent(
        join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "directory-logical", "SKILL.md"),
      ),
    ).toContain("Directory collision body");
    expect(
      await fileExists(
        join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "flat-logical", "SKILL.md"),
      ),
    ).toBe(false);
  });

  it("should not delete Kimi shared-root skills", async () => {
    const testDir = getTestDir();
    const sharedSkillPath = join(testDir, ".agents", "skills", "shared", "SKILL.md");
    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(
      sharedSkillPath,
      [
        "---",
        "name: shared",
        'description: "Shared Agent Skill"',
        "---",
        "User-owned shared skill.",
      ].join("\n"),
    );

    await runGenerate({
      target: "kimi-code",
      features: "skills",
      deleteFiles: true,
    });

    expect(await readFileContent(sharedSkillPath)).toContain("User-owned shared skill");
  });

  it("should keep both targets' skills when they share the .agents/skills root", async () => {
    // `agentsskills` and `replit` write into one directory, so a per-target
    // orphan sweep sees the sibling's freshly written skill as a leftover and
    // deletes the whole directory.
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "spec-only", "SKILL.md"),
      [
        "---",
        'targets: ["agentsskills"]',
        "name: spec-only",
        'description: "Spec only skill"',
        "---",
        "Spec body.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "replit-only", "SKILL.md"),
      [
        "---",
        'targets: ["replit"]',
        "name: replit-only",
        'description: "Replit only skill"',
        "---",
        "Replit body.",
      ].join("\n"),
    );

    await runGenerate({
      target: "agentsskills,replit",
      features: "skills",
      deleteFiles: true,
    });

    expect(
      await readFileContent(join(testDir, ".agents", "skills", "spec-only", "SKILL.md")),
    ).toContain("Spec body.");
    expect(
      await readFileContent(join(testDir, ".agents", "skills", "replit-only", "SKILL.md")),
    ).toContain("Replit body.");

    // A second run must be a no-op: the delete/rewrite churn a per-target sweep
    // causes is what makes `--check` report a permanently out-of-date tree.
    await expect(
      runGenerate({
        target: "agentsskills,replit",
        features: "skills",
        deleteFiles: true,
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).resolves.toMatchObject({ stdout: expect.stringContaining("All files are up to date") });
  });

  it("should still delete a genuine orphan from the shared .agents/skills root", async () => {
    const testDir = getTestDir();
    const orphanPath = join(testDir, ".agents", "skills", "left-over", "SKILL.md");
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md"),
      ["---", "name: review", 'description: "Review"', "---", "Review body."].join("\n"),
    );
    await writeFileContent(
      orphanPath,
      ["---", "name: left-over", 'description: "Left over"', "---", "Left over body."].join("\n"),
    );

    await runGenerate({
      target: "agentsskills",
      features: "skills",
      deleteFiles: true,
    });

    expect(await fileExists(orphanPath)).toBe(false);
  });

  it("should prune a supporting file deleted from a skill the run still generates", async () => {
    // The directory sweep never looks inside a directory whose entry is still
    // there, so a supporting file removed from the source used to survive every
    // generate — and `--check` called the tree up to date while an agent went
    // on reading it.
    const testDir = getTestDir();
    const sourceDirPath = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review");
    const outputDirPath = join(testDir, ".claude", "skills", "review");
    await writeFileContent(
      join(sourceDirPath, "SKILL.md"),
      ["---", "name: review", 'description: "Review"', "---", "Review body."].join("\n"),
    );
    await writeFileContent(join(sourceDirPath, "references", "keep.md"), "Keep me.");
    await writeFileContent(join(sourceDirPath, "references", "stale.md"), "Stale.");

    await runGenerate({ target: "claudecode", features: "skills", deleteFiles: true });
    expect(await fileExists(join(outputDirPath, "references", "stale.md"))).toBe(true);

    // The user's own file, which the loader that carries supporting files
    // refuses on the way in and the sweep must therefore never touch.
    await writeFileContent(join(outputDirPath, ".gitkeep"), "");
    await removeFile(join(sourceDirPath, "references", "stale.md"));

    await expect(
      runGenerate({
        target: "claudecode",
        features: "skills",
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
    // A check run reports; it does not delete.
    expect(await fileExists(join(outputDirPath, "references", "stale.md"))).toBe(true);

    await runGenerate({ target: "claudecode", features: "skills", deleteFiles: true });

    expect(await fileExists(join(outputDirPath, "references", "stale.md"))).toBe(false);
    expect(await readFileContent(join(outputDirPath, "references", "keep.md"))).toContain(
      "Keep me.",
    );
    expect(await fileExists(join(outputDirPath, ".gitkeep"))).toBe(true);
  });

  it("should prune a stale supporting file but keep unmanaged skills with preserveUnownedSkills", async () => {
    // An output root shared with skills Rulesync does not manage: `--delete`
    // alone would remove `manual/` along with the stale file.
    const testDir = getTestDir();
    const sourceDirPath = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "foo");
    const outputDirPath = join(testDir, ".claude", "skills", "foo");
    const unmanagedSkillPath = join(testDir, ".claude", "skills", "manual", "SKILL.md");
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnownedSkills: true }),
    );
    await writeFileContent(
      join(sourceDirPath, "SKILL.md"),
      ["---", "name: foo", 'description: "Foo"', "---", "Foo body."].join("\n"),
    );
    await writeFileContent(join(sourceDirPath, "old.txt"), "old");

    await runGenerate({ target: "claudecode", features: "skills", deleteFiles: true });
    expect(await fileExists(join(outputDirPath, "old.txt"))).toBe(true);

    await writeFileContent(unmanagedSkillPath, "mine");
    await removeFile(join(sourceDirPath, "old.txt"));

    await expect(
      runGenerate({
        target: "claudecode",
        features: "skills",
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
    expect(await fileExists(join(outputDirPath, "old.txt"))).toBe(true);

    await runGenerate({ target: "claudecode", features: "skills", deleteFiles: true });

    expect(await fileExists(join(outputDirPath, "old.txt"))).toBe(false);
    expect(await fileExists(join(outputDirPath, "SKILL.md"))).toBe(true);
    expect(await readFileContent(unmanagedSkillPath)).toBe("mine");

    // Once nothing is stale, the unmanaged skill does not keep `--check` failing.
    await runGenerate({
      target: "claudecode",
      features: "skills",
      deleteFiles: true,
      check: true,
    });
  });

  it("should delete a removed skill but keep the named third-party skills with a preserveUnownedSkills list", async () => {
    // The scenario from the issue: one generated skill and some third-party
    // skills share several targets' output directories. A list names the
    // third-party skills to keep, so removing the generated skill's source
    // still removes its outputs, along with any unnamed unowned skill.
    const testDir = getTestDir();
    const targets = "claudecode,cursor,copilot,agentsskills,takt";
    const skillDirs = [
      join(".claude", "skills"),
      join(".cursor", "skills"),
      join(".github", "skills"),
      join(".agents", "skills"),
    ];
    const taktKnowledgeDir = join(testDir, ".takt", "facets", "knowledge");
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({
        preserveUnownedSkills: [
          "lark-doc",
          "lark-wiki",
          "lark-typo",
          "lark-linked",
          ".hidden-skill",
        ],
      }),
    );
    for (const name of ["kept", "removed"]) {
      await writeFileContent(
        join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, name, "SKILL.md"),
        ["---", `name: ${name}`, `description: "${name}"`, "---", `${name} body.`].join("\n"),
      );
    }

    await runGenerate({ target: targets, features: "skills", deleteFiles: true });
    for (const skillsDir of skillDirs) {
      expect(await fileExists(join(testDir, skillsDir, "removed", "SKILL.md"))).toBe(true);
      await writeFileContent(join(testDir, skillsDir, "lark-doc", "SKILL.md"), "third party");
      await writeFileContent(join(testDir, skillsDir, "lark-wiki", "SKILL.md"), "third party");
      await writeFileContent(join(testDir, skillsDir, "unnamed", "SKILL.md"), "third party");
    }
    expect(await fileExists(join(taktKnowledgeDir, "removed.md"))).toBe(true);
    await writeFileContent(join(taktKnowledgeDir, "lark-doc.md"), "third party");
    // On disk but never swept: an installer's linked skill and a hidden one.
    // Neither is a typo, so neither is reported.
    await writeFileContent(join(testDir, "vendor", "lark-linked", "SKILL.md"), "third party");
    await symlink(
      join(testDir, "vendor", "lark-linked"),
      join(testDir, ".claude", "skills", "lark-linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await writeFileContent(join(testDir, ".cursor", "skills", ".hidden-skill", "SKILL.md"), "x");
    await writeFileContent(join(taktKnowledgeDir, "unnamed.md"), "third party");

    await removeDirectory(join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "removed"));
    await expect(
      runGenerate({
        target: targets,
        features: "skills",
        deleteFiles: true,
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).rejects.toMatchObject({ code: 1 });

    // Twice: the second run has nothing left to remove and must not flip
    // anything the first one kept.
    for (let run = 0; run < 2; run++) {
      await runGenerate({ target: targets, features: "skills", deleteFiles: true });

      for (const skillsDir of skillDirs) {
        expect(await fileExists(join(testDir, skillsDir, "kept", "SKILL.md"))).toBe(true);
        expect(await fileExists(join(testDir, skillsDir, "removed"))).toBe(false);
        expect(await fileExists(join(testDir, skillsDir, "unnamed"))).toBe(false);
        expect(await readFileContent(join(testDir, skillsDir, "lark-doc", "SKILL.md"))).toBe(
          "third party",
        );
        expect(await readFileContent(join(testDir, skillsDir, "lark-wiki", "SKILL.md"))).toBe(
          "third party",
        );
      }
      expect(await fileExists(join(taktKnowledgeDir, "kept.md"))).toBe(true);
      expect(await fileExists(join(taktKnowledgeDir, "removed.md"))).toBe(false);
      expect(await fileExists(join(taktKnowledgeDir, "unnamed.md"))).toBe(false);
      expect(await readFileContent(join(taktKnowledgeDir, "lark-doc.md"))).toBe("third party");
    }

    // The kept third-party skills do not keep `--check` failing, and only the
    // listed name that matches no skill anywhere is reported.
    const { stderr } = await runGenerate({
      target: targets,
      features: "skills",
      deleteFiles: true,
      check: true,
      env: { NODE_ENV: "e2e" },
    });
    expect(stderr).toContain('"preserveUnownedSkills" lists "lark-typo"');
    expect(stderr).not.toContain('lists "lark-doc"');
    expect(stderr).not.toContain('lists "lark-wiki"');
    expect(stderr).not.toContain('lists "lark-linked"');
    expect(stderr).not.toContain('lists ".hidden-skill"');
    expect(
      await readFileContent(join(testDir, ".claude", "skills", "lark-linked", "SKILL.md")),
    ).toBe("third party");
  });

  it("should not delete the takt facet root when the run generates no takt skill", async () => {
    // takt skills are flat files under one shared root, so every candidate the
    // orphan sweep enumerates reports that root as its path. With no takt skill
    // to claim it, the sweep used to delete the root itself and everything the
    // user had put there by hand.
    const testDir = getTestDir();
    const handAuthoredPath = join(testDir, ".takt", "facets", "knowledge", "my-notes", "notes.md");
    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(handAuthoredPath, "Hand-authored notes.");

    await runGenerate({
      target: "takt",
      features: "skills",
      deleteFiles: true,
    });

    expect(await readFileContent(handAuthoredPath)).toContain("Hand-authored notes.");
  });

  it("should keep a hand-authored takt facet file when a takt skill is generated", async () => {
    // The companion case: once the root is claimed the sweep never reached it,
    // so this has always worked. Pinning it keeps the two halves of the guard
    // from drifting apart — the fix must not start sweeping the root when a
    // skill *is* generated either.
    const testDir = getTestDir();
    const handAuthoredPath = join(testDir, ".takt", "facets", "knowledge", "my-notes", "notes.md");
    await writeFileContent(handAuthoredPath, "Hand-authored notes.");
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md"),
      ["---", "name: review", 'description: "Review"', "---", "Review body."].join("\n"),
    );

    await runGenerate({
      target: "takt",
      features: "skills",
      deleteFiles: true,
    });

    expect(await readFileContent(handAuthoredPath)).toContain("Hand-authored notes.");
    expect(
      await readFileContent(join(testDir, ".takt", "facets", "knowledge", "review.md")),
    ).toContain("Review body.");
  });

  it("should sweep a takt knowledge file whose skill source is gone", async () => {
    // Regression test for #2785. The flat files under the shared root are
    // swept by name, since there is no per-skill directory to remove: renaming
    // a skill used to leave its old knowledge file behind for good, and
    // deleting a skill never revoked it from takt.
    const testDir = getTestDir();
    const stalePath = join(testDir, ".takt", "facets", "knowledge", "runbook.md");
    const nestedPath = join(testDir, ".takt", "facets", "knowledge", "my-notes", "notes.md");
    // A hand-authored file directly in the root, under a name takt could never
    // have written. Deliberate: one that *does* look generated is swept, which
    // is why the docs tell users to keep notes in a subdirectory.
    const keptByPolicyPath = join(testDir, ".takt", "facets", "knowledge", "Design Doc.md");
    await writeFileContent(stalePath, "Stale runbook.");
    await writeFileContent(nestedPath, "Hand-authored notes.");
    await writeFileContent(keptByPolicyPath, "Hand-authored design doc.");
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md"),
      ["---", "name: review", 'description: "Review"', "---", "Review body."].join("\n"),
    );

    await runGenerate({
      target: "takt",
      features: "skills",
      deleteFiles: true,
    });

    expect(await fileExists(stalePath)).toBe(false);
    // Only the flat files takt itself could have written are the skills
    // feature's to sweep.
    expect(await readFileContent(nestedPath)).toContain("Hand-authored notes.");
    expect(await readFileContent(keptByPolicyPath)).toContain("Hand-authored design doc.");
    expect(
      await readFileContent(join(testDir, ".takt", "facets", "knowledge", "review.md")),
    ).toContain("Review body.");
  });

  it("should leave the takt knowledge root alone when no skill targets takt", async () => {
    // The root has no source behind it, so rulesync does not manage it: a
    // takt user who keeps their own notes there and runs `--delete` for an
    // unrelated tool's skills must not lose them.
    const testDir = getTestDir();
    const handAuthoredPath = join(testDir, ".takt", "facets", "knowledge", "architecture.md");
    await writeFileContent(handAuthoredPath, "Hand-authored architecture notes.");
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md"),
      [
        "---",
        "name: review",
        'description: "Review"',
        "targets:",
        "  - claudecode",
        "---",
        "Review body.",
      ].join("\n"),
    );

    await runGenerate({
      target: "takt",
      features: "skills",
      deleteFiles: true,
    });

    expect(await readFileContent(handAuthoredPath)).toContain("Hand-authored architecture notes.");
  });

  it.skipIf(process.platform === "win32").each([
    {
      label: "out of the project",
      linkTarget: (testDir: string) => dirname(testDir),
      // The write through the link is refused, not just its claim.
      leadsOutside: true,
      refused: true,
    },
    {
      label: "onto the project root",
      linkTarget: (testDir: string) => testDir,
      // A write landing on the root itself is refused too, so the hand-written
      // root `SKILL.md` below is not overwritten.
      leadsOutside: false,
      refused: true,
    },
    {
      label: "onto its own skills directory",
      linkTarget: () => ".",
      leadsOutside: false,
      refused: false,
    },
    {
      label: "onto an ancestor inside the project",
      linkTarget: () => "..",
      leadsOutside: false,
      refused: false,
    },
  ])(
    "should not let a skill directory linked $label silence other sweeps",
    async ({ linkTarget, leadsOutside, refused }) => {
      // A skill directory that does not land directly below its own skills
      // directory must not claim the tree it lands on, or no file under that
      // tree would ever read as an orphan again.
      const testDir = getTestDir();
      const stalePath = join(testDir, ".claude", "commands", "stale.md");
      const staleSkillPath = join(testDir, ".claude", "skills", "stale", "SKILL.md");
      const rootSkillPath = join(testDir, "SKILL.md");
      const handWrittenSkill = "Hand-written skill notes.";
      await writeFileContent(
        join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md"),
        ["---", "name: review", 'description: "Review"', "---", "Review body."].join("\n"),
      );
      await writeFileContent(
        join(testDir, ".rulesync", "commands", "kept.md"),
        ["---", 'description: "Kept"', "---", "Kept body."].join("\n"),
      );
      await writeFileContent(stalePath, "Stale command.");
      await writeFileContent(staleSkillPath, "Stale skill.");
      await writeFileContent(rootSkillPath, handWrittenSkill);
      await symlink(linkTarget(testDir), join(testDir, ".claude", "skills", "review"));

      const run = runGenerate({
        target: "claudecode",
        features: "skills,commands",
        deleteFiles: true,
      });
      if (refused) {
        await expect(run).rejects.toMatchObject({ code: 1 });
      } else {
        await run;
      }

      expect(await fileExists(stalePath)).toBe(false);
      expect(await fileExists(staleSkillPath)).toBe(false);
      expect(await readFileContent(join(testDir, ".claude", "commands", "kept.md"))).toContain(
        "Kept body.",
      );
      expect(await readFileContent(rootSkillPath)).toBe(handWrittenSkill);
      if (leadsOutside) {
        expect(await fileExists(join(dirname(testDir), "SKILL.md"))).toBe(false);
      }
    },
  );

  it("should skip the sweep of a symlinked Kimi managed skills root with a warning", async () => {
    const testDir = getTestDir();
    const protectedDir = join(testDir, "protected-skills");
    const protectedFile = join(protectedDir, "protected", "SKILL.md");
    const managedRoot = join(testDir, ".kimi-code", "skills");
    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(
      protectedFile,
      ["---", "name: protected", 'description: "Protected skill"', "---", "Keep me."].join("\n"),
    );
    await ensureDir(join(testDir, ".kimi-code"));
    await symlink(protectedDir, managedRoot, process.platform === "win32" ? "junction" : "dir");

    // The link stays inside the project, but sweeping through it would delete
    // a directory rulesync does not manage: the root's sweep is skipped with a
    // warning, and the run itself still succeeds.
    // NODE_ENV=test would suppress the warning in the child process.
    const { stderr } = await runGenerate({
      target: "kimi-code",
      features: "skills",
      deleteFiles: true,
      env: { NODE_ENV: "e2e" },
    });

    expect(stderr).toContain("Skipping the orphan sweep");
    expect(stderr).toContain(join(".kimi-code", "skills"));
    expect(await readFileContent(protectedFile)).toContain("Keep me.");
  });
});

// Skills written under the pseudo-home dir.
const skillsGlobalTargets = [
  {
    target: "theia",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "augmentcode",
    outputPath: join(".augment", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "bob",
    outputPath: join(".bob", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "tabnine",
    outputPath: join(".tabnine", "agent", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "cortexcode",
    outputPath: join(".snowflake", "cortex", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "codewhale",
    outputPath: join(".codewhale", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "commandcode",
    outputPath: join(".commandcode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "qoder",
    outputPath: join(".qoder", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "qodercn",
    outputPath: join(".qoder-cn", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "xum",
    outputPath: join(".xum", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "jcode",
    outputPath: join(".jcode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "openbitfun",
    outputPath: join(openbitfunGlobalSkillsDir(), "test-skill", "SKILL.md"),
  },
  {
    target: "bb",
    outputPath: join(".bb", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "androidstudio",
    outputPath: join(".android-studio", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "continue",
    outputPath: join(".continue", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "claudecode",
    outputPath: join(".claude", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "cursor",
    outputPath: join(".cursor", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "trae",
    outputPath: join(".trae", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kimchi",
    outputPath: join(".config", "kimchi", "harness", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "maki",
    outputPath: join(makiGlobalConfigDir(), "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "aiderdesk",
    outputPath: join(".aider-desk", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "mimocode",
    outputPath: join(".config", "mimocode", "skills", "test-skill", "SKILL.md"),
  },
  { target: "omp", outputPath: join(".omp", "agent", "skills", "test-skill", "SKILL.md") },
  { target: "gajaecode", outputPath: join(".gjc", "agent", "skills", "test-skill", "SKILL.md") },
  {
    target: "opencode",
    outputPath: join(".config", "opencode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "opencodev1",
    outputPath: join(".config", "opencode", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "agentsskills",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "amp",
    outputPath: join(".config", "agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "lettacode",
    outputPath: join(".letta", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "gitlabduo",
    outputPath: join(".gitlab", "duo", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "deepagents",
    outputPath: join(".deepagents", "agent", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "codexcli",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "musecode",
    outputPath: join(".config", "muse", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "copilot",
    outputPath: join(".copilot", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "copilotcli",
    outputPath: join(".copilot", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "grokbuild",
    outputPath: join(".grok", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "qwencode",
    outputPath: join(".qwen", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "junie",
    outputPath: join(".junie", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "cline",
    outputPath: join(".cline", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "codebuddy",
    outputPath: join(".codebuddy", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "freehand",
    outputPath: join(".freehand", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "fx",
    outputPath: join(".fx", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "crush",
    outputPath: join(".config", "crush", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kilo",
    outputPath: join(".kilo", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kimi-code",
    outputPath: join(".kimi-code", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "roo",
    outputPath: join(".roo", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "zoocode",
    outputPath: join(".roo", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "rovo",
    outputPath: join(".rovo", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "rovodev",
    outputPath: join(".rovodev", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "devin",
    outputPath: join(".config", "devin", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "warp",
    outputPath: join(".warp", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "antigravity-ide",
    outputPath: join(".gemini", "config", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "antigravity-cli",
    outputPath: join(".gemini", "antigravity-cli", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "takt",
    outputPath: join(".takt", "facets", "knowledge", "test-skill.md"),
  },
  {
    target: "pi",
    outputPath: join(".pi", "agent", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "replit",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "zed",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "factorydroid",
    outputPath: join(".factory", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "vibe",
    outputPath: join(".vibe", "skills", "test-skill", "SKILL.md"),
  },
  {
    // Hermes Agent reads user skills from the profile's skills/ directory.
    target: "hermesagent",
    outputPath: join(getHermesagentGlobalDir(), "skills", "test-skill", "SKILL.md"),
  },
  {
    // Kiro reads global skills from ~/.kiro/skills/.
    target: "kiro-cli",
    outputPath: join(".kiro", "skills", "test-skill", "SKILL.md"),
  },
  {
    target: "kiro-ide",
    outputPath: join(".kiro", "skills", "test-skill", "SKILL.md"),
  },
  {
    // Reasonix reads global skills from ~/.reasonix/skills/.
    target: "reasonix",
    outputPath: join(".reasonix", "skills", "test-skill", "SKILL.md"),
  },
  {
    // ZCode reads global skills from ~/.zcode/skills/.
    target: "zcode",
    outputPath: join(".zcode", "skills", "test-skill", "SKILL.md"),
  },
  {
    // Zero reads skills only from its user root ~/.local/share/zero/skills/.
    target: "zero",
    outputPath: join(".local", "share", "zero", "skills", "test-skill", "SKILL.md"),
  },
  {
    // DeepSeek Harness reads global skills from ~/.dsh/skills/ ($DSH_HOME default).
    target: "dsh",
    outputPath: join(".dsh", "skills", "test-skill", "SKILL.md"),
  },
  {
    // Pool reads global skills from ~/.config/poolside/skills/ (XDG default).
    target: "pool",
    outputPath: join(".config", "poolside", "skills", "test-skill", "SKILL.md"),
  },
  {
    // OpenClaw reads managed/local skills from ~/.openclaw/skills/ (default state dir).
    target: "openclaw",
    outputPath: join(".openclaw", "skills", "test-skill", "SKILL.md"),
  },
  {
    // DeepCode reads user skills from the cross-tool ~/.agents/skills/.
    target: "deepcode",
    outputPath: join(".agents", "skills", "test-skill", "SKILL.md"),
  },
  {
    // Goose reads global skills from ~/.config/goose/skills/ (and ~/.agents/skills/,
    // which the agentsskills target serves).
    target: "goose",
    outputPath: join(".config", "goose", "skills", "test-skill", "SKILL.md"),
  },
] as const;

describe("E2E: skills (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("global matrix must cover every native global skills tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: SkillsProcessor,
      testedTargets: skillsGlobalTargets.map((e) => e.target),
      global: true,
    });
  });

  it.each([
    { label: "generate", dryRun: false },
    { label: "dry run", dryRun: true },
  ])(
    "should write through a skills root linked inside the home directory and skip its sweep ($label)",
    async ({ dryRun }) => {
      // A dotfiles checkout linked from inside the home directory: writes go
      // through the link, but `--delete` does not sweep through it, and the
      // run succeeds instead of failing after the writes land.
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      const dotfilesSkillsDir = join(homeDir, "dotfiles", "cursor-skills");
      const staleFile = join(dotfilesSkillsDir, "stale", "SKILL.md");
      // A hand-placed file inside a directory this run generates: not swept
      // through the link either.
      const userFile = join(dotfilesSkillsDir, "demo", "notes.md");
      await writeFileContent(
        join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "demo", "SKILL.md"),
        ["---", "name: demo", "description: demo", "---", "Demo body."].join("\n"),
      );
      await writeFileContent(
        staleFile,
        ["---", "name: stale", "description: stale", "---", "Stale body."].join("\n"),
      );
      await writeFileContent(userFile, "User notes.");
      await ensureDir(join(homeDir, ".cursor"));
      await symlink(
        dotfilesSkillsDir,
        join(homeDir, ".cursor", "skills"),
        process.platform === "win32" ? "junction" : "dir",
      );

      // NODE_ENV=test would suppress the warning in the child process.
      const { stderr } = await runGenerate({
        target: "cursor",
        features: "skills",
        global: true,
        deleteFiles: true,
        dryRun,
        env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
      });

      expect(stderr).toContain("Skipping the orphan sweep");
      expect(stderr).toContain(join(".cursor", "skills"));
      expect(await fileExists(staleFile)).toBe(true);
      expect(await readFileContent(userFile)).toBe("User notes.");
      expect(await fileExists(join(dotfilesSkillsDir, "demo", "SKILL.md"))).toBe(!dryRun);
    },
  );

  it("should prune a stale supporting file but keep unmanaged user skills with preserveUnownedSkills", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const sourceDirPath = join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "foo");
    const outputDirPath = join(homeDir, ".claude", "skills", "foo");
    const unmanagedSkillPath = join(homeDir, ".claude", "skills", "manual", "SKILL.md");
    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnownedSkills: true }),
    );
    await writeFileContent(
      join(sourceDirPath, "SKILL.md"),
      ["---", "name: foo", 'description: "Foo"', "---", "Foo body."].join("\n"),
    );
    await writeFileContent(join(sourceDirPath, "old.txt"), "old");
    await writeFileContent(unmanagedSkillPath, "mine");
    const env = { HOME_DIR: homeDir };

    await runGenerate({
      target: "claudecode",
      features: "skills",
      global: true,
      deleteFiles: true,
      env,
    });
    expect(await fileExists(join(outputDirPath, "old.txt"))).toBe(true);

    await removeFile(join(sourceDirPath, "old.txt"));
    await runGenerate({
      target: "claudecode",
      features: "skills",
      global: true,
      deleteFiles: true,
      env,
    });

    expect(await fileExists(join(outputDirPath, "old.txt"))).toBe(false);
    expect(await fileExists(join(outputDirPath, "SKILL.md"))).toBe(true);
    expect(await readFileContent(unmanagedSkillPath)).toBe("mine");
  });

  it("should delete a removed user skill but keep the named ones with a preserveUnownedSkills list", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const skillsDir = join(homeDir, ".claude", "skills");
    const preservedSkillPath = join(skillsDir, "lark-doc", "SKILL.md");
    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnownedSkills: ["lark-doc"] }),
    );
    for (const name of ["kept", "removed"]) {
      await writeFileContent(
        join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, name, "SKILL.md"),
        ["---", `name: ${name}`, `description: "${name}"`, "---", `${name} body.`].join("\n"),
      );
    }
    await writeFileContent(preservedSkillPath, "mine");
    await writeFileContent(join(skillsDir, "unnamed", "SKILL.md"), "mine");
    const env = { HOME_DIR: homeDir };

    await runGenerate({
      target: "claudecode",
      features: "skills",
      global: true,
      deleteFiles: true,
      env,
    });
    expect(await fileExists(join(skillsDir, "removed", "SKILL.md"))).toBe(true);
    expect(await fileExists(join(skillsDir, "unnamed"))).toBe(false);

    await removeDirectory(join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "removed"));
    for (let run = 0; run < 2; run++) {
      await runGenerate({
        target: "claudecode",
        features: "skills",
        global: true,
        deleteFiles: true,
        env,
      });

      expect(await fileExists(join(skillsDir, "kept", "SKILL.md"))).toBe(true);
      expect(await fileExists(join(skillsDir, "removed"))).toBe(false);
      expect(await readFileContent(preservedSkillPath)).toBe("mine");
    }
  });

  it("should import Hermes skill metadata into a target override", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, getHermesagentGlobalDir(), "skills", "test-skill", "SKILL.md"),
      [
        "---",
        "name: test-skill",
        "description: Hermes metadata E2E",
        "version: 2.0.0",
        "author:",
        "  name: Rulesync",
        "platforms: [darwin]",
        "required_environment_variables: [API_TOKEN]",
        "metadata:",
        "  hermes:",
        "    config:",
        "      mode: strict",
        "---",
        "Skill body.",
        "",
      ].join("\n"),
    );

    await runImport({
      target: "hermesagent",
      features: "skills",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = await readFileContent(
      join(homeDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
    );
    expect(imported).toContain("hermesagent:");
    expect(imported).toContain("version: 2.0.0");
    expect(imported).toContain("required_environment_variables:");
    expect(imported).toContain("mode: strict");
  });

  it.each(skillsGlobalTargets)(
    "should generate $target skills in home directory",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const skillContent = `---
root: true
name: test-skill
description: "A test skill for E2E testing"
targets: ["*"]
---
This is the test skill body content.
`;
      await writeFileContent(
        join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
        skillContent,
      );

      await runGenerate({
        target,
        features: "skills",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      expect(generatedContent).toContain("test skill body content");
    },
  );

  it("should ignore non-root skills in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // Setup: Create a root skill and a non-root skill
    const rootSkillContent = `---
root: true
name: root-skill
description: "Root skill"
targets: ["*"]
---
Root skill body
`;
    const nonRootSkillContent = `---
name: non-root-skill
description: "Non-root skill"
targets: ["*"]
---
Non-root skill body
`;
    await writeFileContent(
      join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
      rootSkillContent,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "extra-skill", "SKILL.md"),
      nonRootSkillContent,
    );

    // Execute: Generate skills in global mode
    await runGenerate({
      target: "claudecode",
      features: "skills",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Verify: root skill content is present, non-root skill content is absent
    const generatedContent = await readFileContent(
      join(homeDir, ".claude", "skills", "test-skill", "SKILL.md"),
    );
    expect(generatedContent).toContain("Root skill body");
    expect(generatedContent).not.toContain("Non-root skill body");
  });

  it("should import Kimi flat skills from the shared global root", async () => {
    const homeDir = getHomeDir();

    await writeFileContent(
      join(homeDir, ".agents", "skills", "global-review.md"),
      ["---", 'description: "Reviews changes globally"', "---", "Global flat skill body."].join(
        "\n",
      ),
    );

    await runImport({
      target: "kimi-code",
      features: "skills",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = await readFileContent(
      join(homeDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "global-review", "SKILL.md"),
    );
    expect(imported).toContain("name: global-review");
    expect(imported).toContain("Global flat skill body");
  });
});

describe("E2E: skills (claudecode scheduled-task)", () => {
  const { getTestDir } = useTestDirectory();

  it("should skip claudecode scheduled-task skills at project scope with a warning", async () => {
    // Claude Code reads scheduled tasks only from ~/.claude/scheduled-tasks/,
    // so a project-scope copy would never fire: nothing is written and the
    // user is pointed at --global.
    const testDir = getTestDir();

    const skillContent = `---
name: weekly-review
description: "A scheduled-task skill for E2E testing"
targets: ["*"]
claudecode:
  scheduled-task: true
---
This is the scheduled task body content.
`;
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "weekly-review", "SKILL.md"),
      skillContent,
    );

    // NODE_ENV=test would suppress the warning in the child process.
    const { stderr } = await runGenerate({
      target: "claudecode",
      features: "skills",
      env: { NODE_ENV: "e2e" },
    });

    expect(stderr).toContain("weekly-review");
    expect(stderr).toContain("--global");
    expect(
      await fileExists(join(testDir, ".claude", "scheduled-tasks", "weekly-review", "SKILL.md")),
    ).toBe(false);
    expect(await fileExists(join(testDir, ".claude", "skills", "weekly-review", "SKILL.md"))).toBe(
      false,
    );
  });

  it.each([
    {
      target: "cursor",
      excludedPath: join(".cursor", "skills", "weekly-review", "SKILL.md"),
    },
    {
      target: "copilot",
      excludedPath: join(".github", "skills", "weekly-review", "SKILL.md"),
    },
  ])(
    "should not emit claudecode scheduled-task skills to $target even with targets: ['*']",
    async ({ target, excludedPath }) => {
      const testDir = getTestDir();

      const skillContent = `---
name: weekly-review
description: "A scheduled-task skill for E2E testing"
targets: ["*"]
claudecode:
  scheduled-task: true
---
This is the scheduled task body content.
`;
      await writeFileContent(
        join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "weekly-review", "SKILL.md"),
        skillContent,
      );

      await runGenerate({ target, features: "skills" });

      expect(await fileExists(join(testDir, excludedPath))).toBe(false);
    },
  );

  it("should import claudecode skills from .claude/scheduled-tasks/ with scheduled-task flag", async () => {
    const testDir = getTestDir();

    const skillContent = `---
name: weekly-review
description: "A scheduled-task skill for E2E testing"
---
This is the scheduled task body content.`;
    await writeFileContent(
      join(testDir, ".claude", "scheduled-tasks", "weekly-review", "SKILL.md"),
      skillContent,
    );

    await runImport({ target: "claudecode", features: "skills" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "weekly-review", "SKILL.md"),
    );
    expect(importedContent).toContain("scheduled task body content");
    expect(importedContent).toContain("scheduled-task: true");
  });
});

describe("E2E: skills (claudecode scheduled-task, global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("should route claudecode scheduled-task skills to ~/.claude/scheduled-tasks/", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    const skillContent = `---
name: weekly-review
description: "A scheduled-task skill for E2E testing"
targets: ["*"]
claudecode:
  scheduled-task: true
---
This is the scheduled task body content.
`;
    await writeFileContent(
      join(projectDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "weekly-review", "SKILL.md"),
      skillContent,
    );

    const { stderr } = await runGenerate({
      target: "claudecode",
      features: "skills",
      global: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    expect(stderr).not.toContain("Skipping skill");
    const generatedContent = await readFileContent(
      join(homeDir, ".claude", "scheduled-tasks", "weekly-review", "SKILL.md"),
    );
    expect(generatedContent).toContain("scheduled task body content");

    expect(await fileExists(join(homeDir, ".claude", "skills", "weekly-review", "SKILL.md"))).toBe(
      false,
    );
    expect(
      await fileExists(join(projectDir, ".claude", "scheduled-tasks", "weekly-review", "SKILL.md")),
    ).toBe(false);
  });
});

describe("E2E: skills (warpfactory)", () => {
  const { getTestDir } = useTestDirectory();

  // `factory/skills/` is read by Warp from the committed repository and holds
  // the definition's own built-in skills, so `--delete` leaves it alone.
  it("should keep the factory's own skills with --delete", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
      "---\nname: test-skill\ndescription: A test skill\n---\nDo the test.\n",
    );
    const builtIn = join(testDir, "factory", "skills", "code-review", "SKILL.md");
    await writeFileContent(
      builtIn,
      "---\nname: code-review\ndescription: Review code\n---\nReview.\n",
    );

    await runGenerate({ target: "warpfactory", features: "skills", deleteFiles: true });

    expect(
      await readFileContent(join(testDir, "factory", "skills", "test-skill", "SKILL.md")),
    ).toContain("Do the test.");
    expect(await readFileContent(builtIn)).toContain("Review.");
  });
});
