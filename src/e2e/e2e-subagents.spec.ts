import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { openbitfunGlobalAgentsDir } from "../constants/openbitfun-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { zeroGlobalSpecialistsDir } from "../constants/zero-paths.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import {
  ensureDir,
  fileExists,
  readFileContent,
  removeFile,
  writeFileContent,
} from "../utils/file.js";
import { parseFrontmatter, stringifyFrontmatter } from "../utils/frontmatter.js";
import { getHermesagentGlobalDir } from "../utils/hermesagent.js";
import { loadYaml } from "../utils/yaml.js";
import {
  assertGenerateMatrixCoversTargets,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

const subagentsGenerateTargets = [
  {
    target: "amp",
    outputPath: join(".amp", "plugins", "rulesync-subagents.ts"),
  },
  {
    target: "antigravity-cli",
    outputPath: join(".agents", "agents", "planner.md"),
  },
  {
    target: "antigravity-ide",
    outputPath: join(".agents", "agents", "planner.md"),
  },
  {
    target: "antigravity-plugin",
    outputPath: join("agents", "planner.md"),
  },
  {
    target: "augmentcode",
    outputPath: join(".augment", "agents", "planner.md"),
  },
  {
    target: "augmentcode-plugin",
    outputPath: join("agents", "planner.md"),
  },
  {
    target: "bob",
    outputPath: join(".bob", "custom_modes.yaml"),
  },
  {
    target: "claudecode",
    outputPath: join(".claude", "agents", "planner.md"),
  },
  {
    target: "claudecode-plugin",
    outputPath: join("agents", "planner.md"),
  },
  {
    target: "zcode-plugin",
    outputPath: join("agents", "planner.md"),
  },
  {
    target: "vibe-plugin",
    outputPath: join("ai.mistral.vibe", "agents", "planner.toml"),
  },
  {
    target: "copilotcli-plugin",
    outputPath: join("com.github.copilot", "agents", "planner.agent.md"),
  },
  {
    target: "devin-plugin",
    outputPath: join("agents", "planner", "AGENT.md"),
  },
  {
    target: "kimi-code-plugin",
    outputPath: join("agents", "planner.md"),
  },
  {
    target: "cursor",
    outputPath: join(".cursor", "agents", "planner.md"),
  },
  {
    target: "grokbuild",
    outputPath: join(".grok", "agents", "planner.md"),
  },
  {
    target: "qwencode",
    outputPath: join(".qwen", "agents", "planner.md"),
  },
  {
    target: "tabnine",
    outputPath: join(".tabnine", "agent", "agents", "planner.md"),
  },
  {
    target: "trae",
    outputPath: join(".trae", "agents", "planner.md"),
  },
  {
    target: "cortexcode",
    outputPath: join(".cortex", "agents", "planner.md"),
  },
  {
    target: "codewhale",
    outputPath: join(".codewhale", "agents", "planner.toml"),
  },
  {
    target: "commandcode",
    outputPath: join(".commandcode", "agents", "planner.md"),
  },
  {
    target: "qoder",
    outputPath: join(".qoder", "agents", "planner.md"),
  },
  {
    target: "qodercn",
    outputPath: join(".qoder", "agents", "planner.md"),
  },
  {
    target: "xum",
    outputPath: join(".xum", "agents", "planner.md"),
  },
  {
    target: "openbitfun",
    outputPath: join(".openbitfun", "agents", "planner.md"),
  },
  {
    target: "openhands",
    outputPath: join(".openhands", "agents", "planner.md"),
  },
  {
    target: "codexcli",
    outputPath: join(".codex", "agents", "planner.toml"),
  },
  {
    target: "copilot",
    outputPath: join(".github", "agents", "planner.agent.md"),
  },
  {
    target: "copilotcli",
    outputPath: join(".github", "agents", "planner.agent.md"),
  },
  {
    target: "deepagents",
    outputPath: join(".deepagents", "agents", "planner", "AGENTS.md"),
  },
  { target: "theia", outputPath: join(".agents", "agents", "planner", "agent.md") },
  {
    target: "devin",
    outputPath: join(".devin", "agents", "planner", "AGENT.md"),
  },
  {
    target: "warpfactory",
    outputPath: join("factory", "workers", "planner", "worker.md"),
  },
  {
    target: "aiderdesk",
    outputPath: join(".aider-desk", "agents", "planner", "config.json"),
  },
  {
    target: "kiro",
    outputPath: join(".kiro", "agents", "planner.json"),
  },
  {
    target: "kiro-cli",
    outputPath: join(".kiro", "agents", "planner.json"),
  },
  {
    target: "kiro-ide",
    outputPath: join(".kiro", "agents", "planner.md"),
  },
  {
    target: "lettacode",
    outputPath: join(".letta", "agents", "planner.md"),
  },
  {
    target: "kilo",
    outputPath: join(".kilo", "agents", "planner.md"),
  },
  {
    target: "kimi-code",
    outputPath: join(".kimi-code", "agents", "planner.md"),
  },
  {
    target: "mimocode",
    outputPath: join(".mimocode", "agents", "planner.md"),
  },
  {
    target: "gitlabduo",
    outputPath: join(".agents", "agents", "planner.md"),
  },
  {
    target: "musecode",
    outputPath: join(".agents", "agents", "planner.md"),
  },
  { target: "omp", outputPath: join(".omp", "agents", "planner.md") },
  { target: "gajaecode", outputPath: join(".gjc", "agents", "planner.md") },
  {
    target: "opencode",
    outputPath: join(".opencode", "agents", "planner.md"),
  },
  {
    target: "opencodev1",
    outputPath: join(".opencode", "agents", "planner.md"),
  },
  {
    target: "pool",
    outputPath: join(".poolside", "settings.yaml"),
  },
  {
    target: "rovodev",
    outputPath: join(".rovodev", "subagents", "planner.md"),
  },
  {
    target: "junie",
    outputPath: join(".junie", "agents", "planner.md"),
  },
  {
    target: "takt",
    outputPath: join(".takt", "facets", "personas", "planner.md"),
  },
  {
    target: "factorydroid",
    outputPath: join(".factory", "droids", "planner.md"),
  },
  {
    target: "cline",
    outputPath: join(".cline", "agents", "planner.yaml"),
  },
  {
    target: "codebuddy",
    outputPath: join(".codebuddy", "agents", "planner.md"),
  },
  {
    target: "fx",
    outputPath: join(".fx", "agents", "planner", "prompt.md"),
  },
  {
    target: "vibe",
    outputPath: join(".vibe", "agents", "planner.toml"),
  },
  {
    target: "goose",
    outputPath: join(".goose", "agents", "planner.md"),
  },
  {
    target: "reasonix",
    outputPath: join(".reasonix", "skills", "planner", "SKILL.md"),
  },
  {
    target: "roo",
    outputPath: ".roomodes",
  },
  {
    target: "zoocode",
    outputPath: ".roomodes",
  },
  {
    target: "hermesagent",
    outputPath: join(".hermes", "rulesync", "subagents", "planner.json"),
  },
  {
    target: "zcode",
    outputPath: join(".zcode", "agents", "planner.md"),
  },
  {
    target: "zero",
    outputPath: join(".zero", "specialists", "planner.md"),
  },
  { target: "deepcode", outputPath: join(".agents", "presets", "planner.md") },
] as const;

const subagentsGlobalTargets = [
  { target: "amp", outputPath: join(".config", "amp", "plugins", "rulesync-subagents.ts") },
  { target: "antigravity-cli", outputPath: join(".gemini", "config", "agents", "planner.md") },
  { target: "antigravity-ide", outputPath: join(".gemini", "config", "agents", "planner.md") },
  { target: "augmentcode", outputPath: join(".augment", "agents", "planner.md") },
  { target: "bob", outputPath: join(".bob", "settings", "custom_modes.yaml") },
  { target: "claudecode", outputPath: join(".claude", "agents", "planner.md") },
  { target: "codexcli", outputPath: join(".codex", "agents", "planner.toml") },
  { target: "commandcode", outputPath: join(".commandcode", "agents", "planner.md") },
  { target: "qoder", outputPath: join(".qoder", "agents", "planner.md") },
  { target: "qodercn", outputPath: join(".qoder-cn", "agents", "planner.md") },
  { target: "xum", outputPath: join(".xum", "agents", "planner.md") },
  { target: "openbitfun", outputPath: join(openbitfunGlobalAgentsDir(), "planner.md") },
  { target: "openhands", outputPath: join(".openhands", "agents", "planner.md") },
  { target: "copilot", outputPath: join(".copilot", "agents", "planner.agent.md") },
  { target: "copilotcli", outputPath: join(".copilot", "agents", "planner.agent.md") },
  { target: "cursor", outputPath: join(".cursor", "agents", "planner.md") },
  { target: "grokbuild", outputPath: join(".grok", "agents", "planner.md") },
  { target: "qwencode", outputPath: join(".qwen", "agents", "planner.md") },
  { target: "tabnine", outputPath: join(".tabnine", "agent", "agents", "planner.md") },
  { target: "cortexcode", outputPath: join(".snowflake", "cortex", "agents", "planner.md") },
  { target: "codewhale", outputPath: join(".codewhale", "agents", "planner.toml") },
  { target: "junie", outputPath: join(".junie", "agents", "planner.md") },
  { target: "kiro-cli", outputPath: join(".kiro", "agents", "planner.json") },
  { target: "kiro-ide", outputPath: join(".kiro", "agents", "planner.md") },
  { target: "lettacode", outputPath: join(".letta", "agents", "planner.md") },
  { target: "kilo", outputPath: join(".config", "kilo", "agents", "planner.md") },
  { target: "kimi-code", outputPath: join(".kimi-code", "agents", "planner.md") },
  { target: "mimocode", outputPath: join(".config", "mimocode", "agents", "planner.md") },
  { target: "musecode", outputPath: join(".config", "muse", "agents", "planner.md") },
  { target: "omp", outputPath: join(".omp", "agent", "agents", "planner.md") },
  { target: "gajaecode", outputPath: join(".gjc", "agent", "agents", "planner.md") },
  { target: "opencode", outputPath: join(".config", "opencode", "agents", "planner.md") },
  { target: "opencodev1", outputPath: join(".config", "opencode", "agents", "planner.md") },
  { target: "pool", outputPath: join(".config", "poolside", "settings.yaml") },
  { target: "rovodev", outputPath: join(".rovodev", "subagents", "planner.md") },
  { target: "takt", outputPath: join(".takt", "facets", "personas", "planner.md") },
  { target: "factorydroid", outputPath: join(".factory", "droids", "planner.md") },
  { target: "cline", outputPath: join(".cline", "agents", "planner.yaml") },
  { target: "codebuddy", outputPath: join(".codebuddy", "agents", "planner.md") },
  { target: "fx", outputPath: join(".fx", "agents", "planner", "prompt.md") },
  {
    target: "deepagents",
    outputPath: join(".deepagents", "agent", "agents", "planner", "AGENTS.md"),
  },
  {
    target: "devin",
    outputPath: join(".config", "devin", "agents", "planner", "AGENT.md"),
  },
  { target: "vibe", outputPath: join(".vibe", "agents", "planner.toml") },
  {
    target: "goose",
    outputPath: join(".config", "goose", "agents", "planner.md"),
  },
  {
    target: "reasonix",
    outputPath: join(".reasonix", "skills", "planner", "SKILL.md"),
  },
  {
    target: "hermesagent",
    outputPath: join(getHermesagentGlobalDir(), "rulesync", "subagents", "planner.json"),
  },
  { target: "zcode", outputPath: join(".zcode", "agents", "planner.md") },
  { target: "zero", outputPath: join(zeroGlobalSpecialistsDir(), "planner.md") },
  { target: "deepcode", outputPath: join(".deepcode", "agent-presets", "planner.md") },
] as const;

describe("E2E: subagents", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native subagents tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: SubagentsProcessor,
      testedTargets: subagentsGenerateTargets.map((e) => e.target),
    });
  });

  it.each(subagentsGenerateTargets)(
    "should generate $target subagents",
    async ({ target, outputPath }) => {
      const testDir = getTestDir();

      const subagentContent = `---
name: planner
targets: ["*"]
description: "Plans implementation tasks"
amp:
  model: openai/gpt-5.5
---
You are the planner. Analyze files and create a plan.
`;
      await writeFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
        subagentContent,
      );

      const homeDir = join(testDir, "home");
      await runGenerate({
        target,
        features: "subagents",
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(testDir, outputPath));
      expect(generatedContent).toContain("planner");
      if (target === "vibe") {
        // Vibe ignores `system_prompt`; the body rides `.vibe/prompts/<id>.md`
        // referenced by `system_prompt_id` (issue #2423).
        expect(generatedContent).toContain('system_prompt_id = "planner"');
        expect(await readFileContent(join(testDir, ".vibe", "prompts", "planner.md"))).toContain(
          "Analyze files and create a plan.",
        );
      } else {
        expect(generatedContent).toContain("Analyze files and create a plan.");
      }

      if (target === "hermesagent") {
        expect(
          await readFileContent(join(homeDir, getHermesagentGlobalDir(), "config.yaml")),
        ).toContain("rulesync-subagents");
        expect(await fileExists(join(homeDir, getHermesagentGlobalDir(), ".env"))).toBe(false);
        expect(
          await readFileContent(
            join(testDir, ".hermes", "plugins", "rulesync-subagents", "__init__.py"),
          ),
        ).toContain('Path(__file__).resolve().parents[2] / "rulesync" / "subagents"');
      }
    },
  );

  it.each([{ target: "agentsmd", outputPath: join(".agents", "agents", "planner.md") }])(
    "should generate $target simulated subagents",
    async ({ target, outputPath }) => {
      const testDir = getTestDir();

      const subagentContent = `---
name: planner
targets: ["*"]
description: "Plans implementation tasks"
---
You are the planner. Analyze files and create a plan.
`;
      await writeFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
        subagentContent,
      );

      await runGenerate({ target, features: "subagents", simulateSubagents: true });

      const generatedContent = await readFileContent(join(testDir, outputPath));
      expect(generatedContent).toContain("planner");
      expect(generatedContent).toContain("Analyze files and create a plan.");
    },
  );

  it("should preserve opencode.mode when generating OpenCode subagents", async () => {
    const testDir = getTestDir();

    // Setup: Create a subagent with opencode.mode: primary
    const subagentContent = `---
name: primary-agent
targets: ["*"]
description: "A primary mode agent"
opencode:
  mode: primary
  hidden: false
  tools:
    bash: true
    edit: true
---
You are a primary agent. You appear in the Tab rotation.
`;
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "primary-agent.md"),
      subagentContent,
    );

    await runGenerate({ target: "opencode", features: "subagents" });

    // Verify that the mode is preserved as primary, not defaulting to subagent
    const generatedContent = await readFileContent(
      join(testDir, ".opencode", "agents", "primary-agent.md"),
    );
    expect(generatedContent).toContain("mode: primary");
    expect(generatedContent).not.toContain("mode: subagent");
    expect(generatedContent).toContain("A primary mode agent");
    // OpenCode V2 agents carry no `name` and spell `tools` as `permissions`.
    expect(generatedContent).not.toContain("name:");
    expect(generatedContent).toContain("permissions:");
  });

  it("should default kilo.mode to 'all' when omitted in source", async () => {
    const testDir = getTestDir();

    // Kilo's documented default for user-defined agents is `all`
    // (https://kilo.ai/docs/customize/custom-modes). Rulesync must
    // emit `mode: all` when source frontmatter has no `kilo.mode`,
    // otherwise generated agents are hidden from Kilo's agent picker.
    const subagentContent = `---
name: planner
targets: ["*"]
description: "Plans implementation tasks"
---
You are the planner. Analyze files and create a plan.
`;
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      subagentContent,
    );

    await runGenerate({ target: "kilo", features: "subagents" });

    const generatedContent = await readFileContent(join(testDir, ".kilo", "agents", "planner.md"));
    expect(generatedContent).toContain("mode: all");
    expect(generatedContent).not.toContain("mode: subagent");
    expect(generatedContent).toContain("Analyze files and create a plan.");
  });

  // OpenCode 1.x, MiMo Code and Kilo apply an agent's last matching
  // permission rule, so the same frontmatter in another key order lets the
  // catch-all allow win over the deny.
  it.each([
    { target: "opencodev1", agentsDir: [".opencode", "agents"] },
    { target: "mimocode", agentsDir: [".mimocode", "agents"] },
    { target: "kilo", agentsDir: [".kilo", "agents"] },
  ])(
    "should rewrite a $target agent whose permission map is in an unsafe order",
    async ({ target, agentsDir }) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
        `---
name: reviewer
targets: ["*"]
description: "Reviews changes"
${target}:
  permission:
    bash:
      "*": allow
      "rm *": deny
---
You review changes.
`,
      );
      const agentPath = join(testDir, ...agentsDir, "reviewer.md");
      await runGenerate({ target, features: "subagents" });
      const generated = await readFileContent(agentPath);
      const { frontmatter, body } = parseFrontmatter(generated);
      const permission = frontmatter.permission as { bash: Record<string, string> };
      await writeFileContent(
        agentPath,
        stringifyFrontmatter(body, {
          ...frontmatter,
          permission: { bash: Object.fromEntries(Object.entries(permission.bash).toReversed()) },
        }),
      );

      await expect(
        runGenerate({ target, features: "subagents", check: true }),
      ).rejects.toMatchObject({ code: 1 });

      await runGenerate({ target, features: "subagents" });
      expect(await readFileContent(agentPath)).toBe(generated);
      await runGenerate({ target, features: "subagents", check: true });
    },
  );

  // Canonically the stricter rule wins whatever its order, so an agent
  // authored with a deny before the catch-all allow that would override it in
  // OpenCode is written with the deny last, as the permissions feature writes
  // OpenCode's `permission`.
  it.each([
    { target: "opencodev1", agentsDir: [".opencode", "agents"] },
    { target: "mimocode", agentsDir: [".mimocode", "agents"] },
    { target: "kilo", agentsDir: [".kilo", "agents"] },
    { target: "opencode", agentsDir: [".opencode", "agents"] },
  ])(
    "should write a $target agent authored in an unsafe permission order in the safe order",
    async ({ target, agentsDir }) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
        `---
name: reviewer
targets: ["*"]
description: "Reviews changes"
${target}:
  permission:
    bash:
      "rm *": deny
      "*": allow
---
You review changes.
`,
      );

      await runGenerate({ target, features: "subagents" });

      const { frontmatter } = parseFrontmatter(
        await readFileContent(join(testDir, ...agentsDir, "reviewer.md")),
      );
      if (target === "opencode") {
        expect(frontmatter.permissions).toEqual([
          { action: "shell", resource: "*", effect: "allow" },
          { action: "shell", resource: "rm *", effect: "deny" },
        ]);
      } else {
        const permission = frontmatter.permission as { bash: Record<string, string> };
        expect(Object.entries(permission.bash)).toEqual([
          ["*", "allow"],
          ["rm *", "deny"],
        ]);
      }
    },
  );

  it("should preserve explicit kilo.mode: subagent override", async () => {
    const testDir = getTestDir();

    // Users who want the previous (hidden) behavior can opt back in by
    // explicitly setting `kilo.mode: subagent` in source frontmatter.
    const subagentContent = `---
name: hidden-helper
targets: ["*"]
description: "A subagent-only helper"
kilo:
  mode: subagent
---
You are a subagent-only helper.
`;
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "hidden-helper.md"),
      subagentContent,
    );

    await runGenerate({ target: "kilo", features: "subagents" });

    const generatedContent = await readFileContent(
      join(testDir, ".kilo", "agents", "hidden-helper.md"),
    );
    expect(generatedContent).toContain("mode: subagent");
    expect(generatedContent).not.toContain("mode: all");
  });

  it.each([
    { target: "claudecode", orphanPath: join(".claude", "agents", "orphan.md") },
    { target: "cursor", orphanPath: join(".cursor", "agents", "orphan.md") },
    { target: "grokbuild", orphanPath: join(".grok", "agents", "orphan.md") },
    { target: "tabnine", orphanPath: join(".tabnine", "agent", "agents", "orphan.md") },
    { target: "trae", orphanPath: join(".trae", "agents", "orphan.md") },
    { target: "cortexcode", orphanPath: join(".cortex", "agents", "orphan.md") },
    { target: "zero", orphanPath: join(".zero", "specialists", "orphan.md") },
    { target: "codewhale", orphanPath: join(".codewhale", "agents", "orphan.toml") },
    { target: "commandcode", orphanPath: join(".commandcode", "agents", "orphan.md") },
    { target: "qoder", orphanPath: join(".qoder", "agents", "orphan.md") },
    { target: "xum", orphanPath: join(".xum", "agents", "orphan.md") },
    { target: "openbitfun", orphanPath: join(".openbitfun", "agents", "orphan.md") },
    { target: "openhands", orphanPath: join(".openhands", "agents", "orphan.md") },
    { target: "deepcode", orphanPath: join(".agents", "presets", "orphan.md") },
    { target: "codexcli", orphanPath: join(".codex", "agents", "orphan.toml") },
    { target: "copilot", orphanPath: join(".github", "agents", "orphan.md") },
    { target: "deepagents", orphanPath: join(".deepagents", "agents", "orphan", "AGENTS.md") },
    { target: "theia", orphanPath: join(".agents", "agents", "orphan", "agent.md") },
    { target: "devin", orphanPath: join(".devin", "agents", "orphan", "AGENT.md") },
    { target: "aiderdesk", orphanPath: join(".aider-desk", "agents", "orphan", "config.json") },
    { target: "kiro", orphanPath: join(".kiro", "agents", "orphan.json") },
    { target: "kiro-cli", orphanPath: join(".kiro", "agents", "orphan.json") },
    { target: "kiro-ide", orphanPath: join(".kiro", "agents", "orphan.md") },
    { target: "lettacode", orphanPath: join(".letta", "agents", "orphan.md") },
    { target: "junie", orphanPath: join(".junie", "agents", "orphan.md") },
    { target: "factorydroid", orphanPath: join(".factory", "droids", "orphan.md") },
    { target: "cline", orphanPath: join(".cline", "agents", "orphan.yaml") },
    { target: "codebuddy", orphanPath: join(".codebuddy", "agents", "orphan.md") },
    { target: "fx", orphanPath: join(".fx", "agents", "orphan", "profile.json") },
    { target: "vibe", orphanPath: join(".vibe", "agents", "orphan.toml") },
    { target: "goose", orphanPath: join(".goose", "agents", "orphan.md") },
  ])(
    "should fail in check mode when delete would remove an orphan $target subagent file",
    async ({ target, orphanPath }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
      // AiderDesk reads only profiles enabled as subagents back.
      const orphanContent =
        target === "claudecode"
          ? "---\nname: orphan\ndescription: An orphaned agent\n---\n# orphan\n"
          : target === "aiderdesk"
            ? JSON.stringify({ id: "orphan", name: "orphan", subagent: { enabled: true } })
            : "# orphan\n";
      await writeFileContent(join(testDir, orphanPath), orphanContent);

      await expect(
        runGenerate({
          target,
          features: "subagents",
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

      expect(await readFileContent(join(testDir, orphanPath))).toBe(orphanContent);
    },
  );
});

describe("E2E: subagents (pool)", () => {
  const { getTestDir } = useTestDirectory();

  it("should merge Pool subagents into settings.yaml without touching other keys", async () => {
    const testDir = getTestDir();

    // Pool keeps every subagent inside its settings file, next to keys rulesync
    // does not own; `subagents.default` and the built-in `general` agent stay
    // while the agents rulesync generated previously are replaced.
    await writeFileContent(
      join(testDir, ".poolside", "settings.yaml"),
      [
        "pool:",
        "  model: default",
        "subagents:",
        "  default: general",
        "  agents:",
        "    general:",
        "      type: in_process",
        "    stale:",
        "      type: in_process",
        "      description: Gone from rulesync",
        "",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      `---
name: planner
targets: ["pool"]
description: "Plans implementation tasks"
pool:
  inherit_agent_config: true
---
You are the planner. Analyze files and create a plan.
`,
    );

    await runGenerate({ target: "pool", features: "subagents" });

    const generatedContent = await readFileContent(join(testDir, ".poolside", "settings.yaml"));
    expect(generatedContent).toContain("model: default");
    expect(generatedContent).toContain("default: general");
    expect(generatedContent).toContain("general:");
    expect(generatedContent).toContain("planner:");
    expect(generatedContent).toContain("inherit_agent_config: true");
    expect(generatedContent).toContain("Analyze files and create a plan.");
    expect(generatedContent).not.toContain("stale");
  });

  it("should retract Pool agents once the last rulesync subagent is removed", async () => {
    const testDir = getTestDir();
    const sourcePath = join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md");

    await writeFileContent(
      join(testDir, ".poolside", "settings.yaml"),
      ["pool:", "  model: default", "subagents:", "  default: general", ""].join("\n"),
    );
    await writeFileContent(
      sourcePath,
      `---
name: planner
targets: ["pool"]
description: "Plans implementation tasks"
---
You are the planner.
`,
    );
    await runGenerate({ target: "pool", features: "subagents" });
    expect(await readFileContent(join(testDir, ".poolside", "settings.yaml"))).toContain(
      "planner:",
    );

    // With no source left there is nothing to generate, but the agents written
    // earlier still belong to rulesync and must not linger in settings.yaml.
    await removeFile(sourcePath);
    await runGenerate({ target: "pool", features: "subagents" });

    const generatedContent = await readFileContent(join(testDir, ".poolside", "settings.yaml"));
    expect(generatedContent).toContain("model: default");
    expect(generatedContent).toContain("default: general");
    expect(generatedContent).not.toContain("planner");
  });

  it("should leave Pool agents alone when the project has no subagents directory", async () => {
    const testDir = getTestDir();
    const settingsContent = [
      "subagents:",
      "  default: general",
      "  agents:",
      "    general:",
      "      type: in_process",
      "    mine:",
      "      type: in_process",
      "      description: Hand-written",
      "",
    ].join("\n");

    // Without `.rulesync/subagents/` the project never adopted the feature:
    // a plain `generate` must not take the user's own agents away.
    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(join(testDir, ".poolside", "settings.yaml"), settingsContent);

    await runGenerate({ target: "pool", features: "subagents" });

    expect(await readFileContent(join(testDir, ".poolside", "settings.yaml"))).toBe(
      settingsContent,
    );
  });

  it("should import Pool subagents from settings.yaml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".poolside", "settings.yaml"),
      [
        "subagents:",
        "  default: general",
        "  agents:",
        "    general:",
        "      type: in_process",
        "    planner:",
        "      type: in_process",
        "      description: Plans implementation tasks",
        "      instructions: Break down tasks into steps.",
        "    runner:",
        "      type: command",
        "      description: External ACP agent",
        "      command: my-agent",
        "",
      ].join("\n"),
    );

    await runImport({ target: "pool", features: "subagents" });

    const planner = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(planner).toContain("name: planner");
    expect(planner).toContain("Break down tasks into steps.");
    expect(planner).not.toContain("in_process");

    const runner = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "runner.md"),
    );
    expect(runner).toContain("type: command");
    expect(runner).toContain("command: my-agent");

    expect(
      await fileExists(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "general.md")),
    ).toBe(false);
  });
});

describe("E2E: subagents (import)", () => {
  const { getTestDir } = useTestDirectory();

  it("should import Hermes project subagents into the RuleSync source directory", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".hermes", "rulesync", "subagents", "planner.json"),
      JSON.stringify({
        slug: "planner",
        name: "Planner",
        description: "Plans implementation tasks",
        prompt: "Break down tasks into steps.",
      }),
    );

    await runImport({ target: "hermesagent", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("Planner");
    expect(importedContent).toContain("Break down tasks into steps.");
  });

  it.each([
    { target: "claudecode", sourcePath: join(".claude", "agents", "planner.md") },
    { target: "antigravity-cli", sourcePath: join(".agents", "agents", "planner.md") },
    { target: "antigravity-ide", sourcePath: join(".agents", "agents", "planner.md") },
    { target: "cursor", sourcePath: join(".cursor", "agents", "planner.md") },
    { target: "tabnine", sourcePath: join(".tabnine", "agent", "agents", "planner.md") },
    { target: "trae", sourcePath: join(".trae", "agents", "planner.md") },
    { target: "cortexcode", sourcePath: join(".cortex", "agents", "planner.md") },
    { target: "commandcode", sourcePath: join(".commandcode", "agents", "planner.md") },
    { target: "qoder", sourcePath: join(".qoder", "agents", "planner.md") },
    { target: "xum", sourcePath: join(".xum", "agents", "planner.md") },
    { target: "openbitfun", sourcePath: join(".openbitfun", "agents", "planner.md") },
    { target: "openhands", sourcePath: join(".openhands", "agents", "planner.md") },
    { target: "lettacode", sourcePath: join(".letta", "agents", "planner.md") },
    { target: "copilot", sourcePath: join(".github", "agents", "planner.md") },
    { target: "kimi-code", sourcePath: join(".kimi-code", "agents", "planner.md") },
    { target: "mimocode", sourcePath: join(".mimocode", "agents", "planner.md") },
    { target: "gitlabduo", sourcePath: join(".agents", "agents", "planner.md") },
    { target: "musecode", sourcePath: join(".agents", "agents", "planner.md") },
    { target: "omp", sourcePath: join(".omp", "agents", "planner.md") },
    { target: "gajaecode", sourcePath: join(".gjc", "agents", "planner.md") },
    { target: "opencode", sourcePath: join(".opencode", "agents", "planner.md") },
    { target: "opencodev1", sourcePath: join(".opencode", "agents", "planner.md") },
    { target: "deepagents", sourcePath: join(".deepagents", "agents", "planner", "AGENTS.md") },
    { target: "junie", sourcePath: join(".junie", "agents", "planner.md") },
    { target: "factorydroid", sourcePath: join(".factory", "droids", "planner.md") },
    { target: "cline", sourcePath: join(".cline", "agents", "planner.yaml") },
    { target: "codebuddy", sourcePath: join(".codebuddy", "agents", "planner.md") },
    { target: "devin", sourcePath: join(".devin", "agents", "planner", "AGENT.md") },
    { target: "warpfactory", sourcePath: join("factory", "workers", "planner", "worker.md") },
    { target: "zcode", sourcePath: join(".zcode", "agents", "planner.md") },
    { target: "zero", sourcePath: join(".zero", "specialists", "planner.md") },
    { target: "deepcode", sourcePath: join(".agents", "presets", "planner.md") },
  ])("should import $target subagents", async ({ target, sourcePath }) => {
    const testDir = getTestDir();

    const subagentContent = `---
name: planner
description: "Plans implementation tasks"
roleDefinition: You are the planner. Analyze files and create a plan.
---
# Instructions
Break down tasks into steps.
`;
    await writeFileContent(join(testDir, sourcePath), subagentContent);

    await runImport({ target, features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("planner");
  });

  it("should import theia custom agents and generate them back with defaultLLM", async () => {
    const testDir = getTestDir();
    const agentPath = join(testDir, ".agents", "agents", "planner", "agent.md");

    await writeFileContent(
      agentPath,
      [
        "---",
        "name: Planner",
        'description: "Plans implementation tasks"',
        "defaultLLM: openai/gpt-5",
        "showInChat: true",
        "---",
        "Break down tasks into steps.",
        "",
      ].join("\n"),
    );
    // A flat file in the same root belongs to the agentsmd / Antigravity
    // targets; Theia only reads `<id>/agent.md`.
    await writeFileContent(
      join(testDir, ".agents", "agents", "other.md"),
      "---\nname: other\n---\nNot a Theia agent.\n",
    );

    // Theia skips an agent.md without defaultLLM, and so does the import.
    await writeFileContent(
      join(testDir, ".agents", "agents", "broken", "agent.md"),
      "---\nname: Broken\ndescription: No model\n---\nBody\n",
    );

    await runImport({ target: "theia", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("name: Planner");
    expect(importedContent).toContain("defaultLLM: openai/gpt-5");
    expect(importedContent).toContain("showInChat: true");
    expect(await fileExists(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "other.md"))).toBe(
      false,
    );
    expect(await fileExists(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "broken.md"))).toBe(
      false,
    );

    await removeFile(agentPath);
    await runGenerate({ target: "theia", features: "subagents", deleteFiles: true });

    const generated = await readFileContent(agentPath);
    expect(generated).toContain("name: Planner");
    expect(generated).toContain("defaultLLM: openai/gpt-5");
    expect(generated).toContain("Break down tasks into steps.");
    expect(await fileExists(join(testDir, ".agents", "agents", "other.md"))).toBe(true);
    // `--delete` sweeps an agent folder no rulesync subagent accounts for.
    expect(await fileExists(join(testDir, ".agents", "agents", "broken", "agent.md"))).toBe(false);
  });

  it("should import a flat devin subagent and default its name to the file name", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".devin", "agents", "reviewer.md"),
      `---
description: Reviews code changes
---
Review the diff.
`,
    );
    await writeFileContent(join(testDir, ".devin", "agents", "README.md"), "# Agents\n");

    await runImport({ target: "devin", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
    );
    expect(importedContent).toContain("name: reviewer");
    expect(importedContent).toContain("Review the diff.");
    expect(await fileExists(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "README.md"))).toBe(
      false,
    );
  });

  it("should round-trip nested Claude Code subagents through generate --delete", async () => {
    const testDir = getTestDir();
    const nestedPath = join("review", "security-reviewer.md");
    const toolPath = join(testDir, ".claude", "agents", nestedPath);
    const readmePath = join(testDir, ".claude", "agents", "review", "README.md");
    await writeFileContent(readmePath, "# Review agents\n");
    await writeFileContent(
      toolPath,
      `---
name: security-reviewer
description: Reviews code for security issues
---
Review the code for security issues.
`,
    );

    await runImport({ target: "claudecode", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, nestedPath),
    );
    expect(importedContent).toContain("security-reviewer");
    expect(importedContent).toContain("targets:\n  - claudecode");

    await runGenerate({
      target: "claudecode",
      features: "subagents",
      deleteFiles: true,
    });

    expect(await readFileContent(toolPath)).toContain("Review the code for security issues.");
    expect(await readFileContent(readmePath)).toBe("# Review agents\n");
  });

  it("should import codewhale subagents from TOML agent profiles", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".codewhale", "agents", "planner.toml"),
      [
        'id = "planner"',
        'display_name = "Planner"',
        'description = "Plans implementation tasks"',
        'reasoning_effort = "high"',
        "",
        "[instructions]",
        'text = "Break down tasks into steps."',
        "",
      ].join("\n"),
    );

    await runImport({ target: "codewhale", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("name: Planner");
    expect(importedContent).toContain("reasoning_effort: high");
    expect(importedContent).toContain("Break down tasks into steps.");
  });

  it("should import codewhale Markdown agent profiles and skip notes and unreadable files", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".codewhale", "agents", "reviewer.md"),
      [
        "---",
        "name: reviewer",
        "description: Inspect changes for regressions",
        "tools: Read, Grep",
        "---",
        "Review the changed behavior and cite the relevant source.",
        "",
      ].join("\n"),
    );
    await writeFileContent(join(testDir, ".codewhale", "agents", "README.md"), "# Agents\n");
    // An unreadable Markdown profile is skipped with a warning; it must not
    // abort the import of the other profiles.
    await writeFileContent(
      join(testDir, ".codewhale", "agents", "broken.md"),
      "---\nname: broken\nno closing fence\n",
    );
    await writeFileContent(
      join(testDir, ".codewhale", "agents", "planner.toml"),
      'id = "planner"\n\n[instructions]\ntext = "Plan."\n',
    );

    await runImport({ target: "codewhale", features: "subagents" });

    expect(
      await readFileContent(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md")),
    ).toContain("Plan.");
    expect(await fileExists(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "broken.md"))).toBe(
      false,
    );

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
    );
    expect(importedContent).toContain("name: reviewer");
    expect(importedContent).toContain("base_role: explore");
    expect(importedContent).toContain("Review the changed behavior and cite the relevant source.");
    expect(await fileExists(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "README.md"))).toBe(
      false,
    );
  });

  it("should warn when a generated codewhale profile shares its id with a Markdown profile", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      "---\ntargets: ['*']\nname: planner\ndescription: Plans\n---\nPlan.\n",
    );
    const markdownPath = join(testDir, ".codewhale", "agents", "planner.md");
    const markdownContent = "---\nname: planner\n---\nHand-written.\n";
    await writeFileContent(markdownPath, markdownContent);

    // NODE_ENV=test would suppress the warning in the child process.
    const { stderr } = await runGenerate({
      target: "codewhale",
      features: "subagents",
      deleteFiles: true,
      env: { NODE_ENV: "e2e" },
    });

    expect(stderr).toContain('Codewhale agent profile id "planner"');
    expect(await readFileContent(join(testDir, ".codewhale", "agents", "planner.toml"))).toContain(
      "Plan.",
    );
    expect(await readFileContent(markdownPath)).toBe(markdownContent);
  });

  it("should warn about an unclosed codewhale Markdown profile and keep a case-only twin of a generated profile", async () => {
    const testDir = getTestDir();
    const agentsDir = join(testDir, ".codewhale", "agents");

    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "Reviewer.md"),
      "---\ntargets: ['*']\nname: Reviewer\ndescription: Reviews\n---\nReview.\n",
    );
    const brokenPath = join(agentsDir, "broken.md");
    const brokenContent = "---\nname: broken\n\nNo closing fence.\n";
    await writeFileContent(brokenPath, brokenContent);
    const twinPath = join(agentsDir, "reviewer.toml");
    const twinContent = 'name = "reviewer"\n';
    await writeFileContent(twinPath, twinContent);
    const caseSensitive = !(await fileExists(join(agentsDir, "Reviewer.toml")));

    // NODE_ENV=test would suppress the warnings in the child process.
    const { stderr } = await runGenerate({
      target: "codewhale",
      features: "subagents",
      deleteFiles: true,
      env: { NODE_ENV: "e2e" },
    });

    expect(stderr).toContain(
      `${join(".codewhale", "agents", "broken.md")} opens a frontmatter block but has no closing`,
    );
    expect(await readFileContent(brokenPath)).toBe(brokenContent);
    if (caseSensitive) {
      // Two files on this filesystem: the twin is kept, never swept, and named.
      expect(await readFileContent(twinPath)).toBe(twinContent);
      expect(await readFileContent(join(agentsDir, "Reviewer.toml"))).toContain("Review.");
      expect(stderr).toContain("its name differs only in case or Unicode normalization from");
    } else {
      expect(await readFileContent(twinPath)).toContain("Review.");
    }
  });

  it("should import junie subagents from the shared .agents directory", async () => {
    const testDir = getTestDir();

    const subagentContent = `---
name: planner
description: "Plans implementation tasks"
---
# Instructions
Break down tasks into steps.
`;
    // Junie also discovers subagents from the cross-tool `.agents/` directory,
    // not just `.junie/agents/`.
    await writeFileContent(join(testDir, ".agents", "planner.md"), subagentContent);

    await runImport({ target: "junie", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("planner");
  });

  it("should recursively import Kimi Code subagents and flatten them by agent name", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".kimi-code", "agents", "review", "security.md"),
      [
        "---",
        "name: security-reviewer",
        'description: "Reviews security-sensitive changes"',
        "---",
        "Review the change for security issues.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".kimi-code", "agents", "audit", "security.md"),
      [
        "---",
        "name: security-auditor",
        'description: "Audits security controls"',
        "---",
        "Audit the configured security controls.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".kimi-code", "agents", "z-duplicate", "reviewer.md"),
      [
        "---",
        "name: security-reviewer",
        'description: "Duplicate reviewer"',
        "---",
        "This duplicate must not overwrite the first reviewer.",
      ].join("\n"),
    );

    await runImport({ target: "kimi-code", features: "subagents" });

    const reviewer = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "security-reviewer.md"),
    );
    expect(reviewer).toContain("Review the change");
    expect(reviewer).not.toContain("duplicate must not overwrite");
    expect(
      await readFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "security-auditor.md"),
      ),
    ).toContain("Audit the configured");
  });

  it("should import Kimi Code subagents from the shared .agents root", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".agents", "agents", "shared-reviewer.md"),
      [
        "---",
        "name: shared-reviewer",
        'description: "Reviews from the shared root"',
        "---",
        "Review changes from the shared agent root.",
      ].join("\n"),
    );

    await runImport({ target: "kimi-code", features: "subagents" });

    expect(
      await readFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "shared-reviewer.md"),
      ),
    ).toContain("shared agent root");
  });

  it("should preserve distinct Kimi subagents with the same relative path", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".kimi-code", "agents", "team", "reviewer.md"),
      [
        "---",
        "name: primary-reviewer",
        'description: "Primary reviewer"',
        "---",
        "Primary reviewer body.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".agents", "agents", "team", "reviewer.md"),
      [
        "---",
        "name: shared-reviewer",
        'description: "Shared reviewer"',
        "---",
        "Shared reviewer body.",
      ].join("\n"),
    );

    await runImport({ target: "kimi-code", features: "subagents" });

    expect(
      await readFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "primary-reviewer.md"),
      ),
    ).toContain("Primary reviewer body");
    expect(
      await readFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "shared-reviewer.md"),
      ),
    ).toContain("Shared reviewer body");
  });

  it("should not delete Kimi Code subagents from the shared .agents root", async () => {
    const testDir = getTestDir();
    const sharedAgentPath = join(testDir, ".agents", "agents", "shared-reviewer.md");
    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(
      sharedAgentPath,
      [
        "---",
        "name: shared-reviewer",
        'description: "Shared reviewer"',
        "---",
        "User-owned shared reviewer.",
      ].join("\n"),
    );

    await runGenerate({
      target: "kimi-code",
      features: "subagents",
      deleteFiles: true,
    });

    expect(await readFileContent(sharedAgentPath)).toContain("User-owned shared reviewer");
  });

  it("should keep both targets' subagents when they share the .agents/agents root", async () => {
    // `antigravity-ide` and `antigravity-cli` write into one directory, so a
    // per-target orphan sweep sees the sibling's freshly written file as a
    // leftover and deletes it.
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "cli-only.md"),
      [
        "---",
        'targets: ["antigravity-cli"]',
        "name: cli-only",
        'description: "CLI only agent"',
        "---",
        "CLI body.",
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "ide-only.md"),
      [
        "---",
        'targets: ["antigravity-ide"]',
        "name: ide-only",
        'description: "IDE only agent"',
        "---",
        "IDE body.",
      ].join("\n"),
    );

    await runGenerate({
      target: "antigravity-ide,antigravity-cli",
      features: "subagents",
      deleteFiles: true,
    });

    expect(await readFileContent(join(testDir, ".agents", "agents", "cli-only.md"))).toContain(
      "CLI body.",
    );
    expect(await readFileContent(join(testDir, ".agents", "agents", "ide-only.md"))).toContain(
      "IDE body.",
    );

    // A second run must be a no-op: the delete/rewrite churn a per-target sweep
    // causes is what makes `--check` report a permanently out-of-date tree.
    await expect(
      runGenerate({
        target: "antigravity-ide,antigravity-cli",
        features: "subagents",
        deleteFiles: true,
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).resolves.toMatchObject({ stdout: expect.stringContaining("All files are up to date") });
  });

  it("should still delete a genuine orphan from the shared .agents/agents root", async () => {
    const testDir = getTestDir();
    const orphanPath = join(testDir, ".agents", "agents", "left-over.md");
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
      [
        "---",
        'targets: ["antigravity-cli"]',
        "name: reviewer",
        'description: "Reviewer"',
        "---",
        "Reviewer body.",
      ].join("\n"),
    );
    await writeFileContent(
      orphanPath,
      ["---", "name: left-over", 'description: "Left over"', "---", "Left over body."].join("\n"),
    );

    await runGenerate({
      target: "antigravity-cli",
      features: "subagents",
      deleteFiles: true,
    });

    expect(await fileExists(orphanPath)).toBe(false);
  });

  it("should not follow directory symlinks while deleting Kimi Code subagents", async () => {
    const testDir = getTestDir();
    const protectedDir = join(testDir, "protected-agents");
    const protectedFile = join(protectedDir, "notes.md");
    const linkedDir = join(testDir, ".kimi-code", "agents", "external");
    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(protectedFile, "Protected notes.\n");
    await ensureDir(join(testDir, ".kimi-code", "agents"));
    await symlink(protectedDir, linkedDir, process.platform === "win32" ? "junction" : "dir");

    await runGenerate({
      target: "kimi-code",
      features: "subagents",
      deleteFiles: true,
    });

    expect(await readFileContent(protectedFile)).toBe("Protected notes.\n");
  });

  it("should import goose subagents (custom-agent Markdown)", async () => {
    const testDir = getTestDir();

    const agentContent = [
      "---",
      "name: planner",
      "description: Plans tasks",
      "---",
      "",
      "Break down tasks into steps.",
    ].join("\n");
    await writeFileContent(join(testDir, ".goose", "agents", "planner.md"), agentContent);

    await runImport({ target: "goose", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("planner");
  });

  it("should import kiro subagents (JSON format)", async () => {
    const testDir = getTestDir();

    const subagentContent = JSON.stringify(
      { description: "Plans tasks", prompt: "Break down tasks into steps." },
      null,
      2,
    );
    await writeFileContent(join(testDir, ".kiro", "agents", "planner.json"), subagentContent);

    await runImport({ target: "kiro", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("planner");
    expect(importedContent).toContain("kiro");
  });

  it("should import kiro-cli subagents (JSON format)", async () => {
    const testDir = getTestDir();

    const subagentContent = JSON.stringify(
      { description: "Plans tasks", prompt: "Break down tasks into steps." },
      null,
      2,
    );
    await writeFileContent(join(testDir, ".kiro", "agents", "planner.json"), subagentContent);

    await runImport({ target: "kiro-cli", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("planner");
    expect(importedContent).toContain("kiro-cli");
  });

  // `.aider-desk/agents/` also holds AiderDesk's own files and the user's
  // main-agent profiles; the orphan sweep removes only subagent profiles.
  it("should keep aiderdesk files that are not subagent profiles on generate --delete", async () => {
    const testDir = getTestDir();
    const agentsDir = join(testDir, ".aider-desk", "agents");
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      "---\nname: planner\ndescription: Plans tasks\n---\nPlan.\n",
    );
    const kept = {
      [join(agentsDir, "order.json")]: JSON.stringify({ planner: 0, mine: 1 }),
      [join(agentsDir, "planner", "rules", "style.md")]: "Be brief.\n",
      [join(agentsDir, "mine", "config.json")]: JSON.stringify({ id: "mine", name: "Mine" }),
      [join(agentsDir, "off", "config.json")]: JSON.stringify({
        id: "off",
        name: "Off",
        subagent: { enabled: false },
      }),
    };
    for (const [path, content] of Object.entries(kept)) {
      await writeFileContent(path, content);
    }
    const orphan = join(agentsDir, "old", "config.json");
    await writeFileContent(
      orphan,
      JSON.stringify({ id: "old", name: "old", subagent: { enabled: true } }),
    );

    await runGenerate({ target: "aiderdesk", features: "subagents", deleteFiles: true });

    const generated = JSON.parse(await readFileContent(join(agentsDir, "planner", "config.json")));
    expect(generated).toMatchObject({ id: "planner", subagent: { enabled: true } });
    expect(await fileExists(orphan)).toBe(false);
    for (const [path, content] of Object.entries(kept)) {
      expect(await readFileContent(path)).toBe(content);
    }
  });

  it("should import fx subagents from agent profiles and their prompt.md", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".fx", "agents", "planner", "profile.json"),
      JSON.stringify({ description: "Plans implementation tasks", effort: "high" }),
    );
    await writeFileContent(
      join(testDir, ".fx", "agents", "planner", "prompt.md"),
      "Break down tasks into steps.\n",
    );

    await runImport({ target: "fx", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("Plans implementation tasks");
    expect(importedContent).toContain("effort: high");
    expect(importedContent).toContain("Break down tasks into steps.");
  });

  it("should import aiderdesk subagents from agent profiles", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".aider-desk", "agents", "planner", "config.json"),
      JSON.stringify({
        id: "planner",
        name: "planner",
        subagent: {
          enabled: true,
          description: "Plans implementation tasks",
          systemPrompt: "Break down tasks into steps.",
        },
      }),
    );

    await runImport({ target: "aiderdesk", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("Plans implementation tasks");
    expect(importedContent).toContain("Break down tasks into steps.");
  });

  it("should import kiro-ide subagents (Markdown format)", async () => {
    const testDir = getTestDir();

    const subagentContent = `---
name: planner
description: "Plans implementation tasks"
---
Break down tasks into steps.
`;
    await writeFileContent(join(testDir, ".kiro", "agents", "planner.md"), subagentContent);

    await runImport({ target: "kiro-ide", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("planner");
  });

  it("should import vibe subagents from TOML", async () => {
    const testDir = getTestDir();

    const subagentContent = [
      'agent_type = "agent"',
      'display_name = "Planner"',
      'description = "Plans implementation tasks"',
      'system_prompt = "Break down tasks into steps."',
    ].join("\n");
    await writeFileContent(join(testDir, ".vibe", "agents", "planner.toml"), subagentContent);

    await runImport({ target: "vibe", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("Planner");
    // The legacy `system_prompt` key is still read back.
    expect(importedContent).toContain("Break down tasks into steps.");
  });

  it("should import a vibe subagent whose prompt lives in .vibe/prompts (issue #2423)", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".vibe", "agents", "planner.toml"),
      [
        'agent_type = "agent"',
        'display_name = "Planner"',
        'description = "Plans implementation tasks"',
        'system_prompt_id = "planner"',
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, ".vibe", "prompts", "planner.md"),
      "Break down tasks into steps.",
    );

    await runImport({ target: "vibe", features: "subagents" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("Break down tasks into steps.");
  });
});

describe("E2E: subagents (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("should import Hermes global subagents into the global RuleSync source directory", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, getHermesagentGlobalDir(), "rulesync", "subagents", "planner.json"),
      JSON.stringify({
        slug: "planner",
        name: "Planner",
        description: "Plans implementation tasks",
        prompt: "Break down tasks into steps.",
      }),
    );

    await runImport({
      target: "hermesagent",
      features: "subagents",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const importedContent = await readFileContent(
      join(homeDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
    );
    expect(importedContent).toContain("Planner");
    expect(importedContent).toContain("Break down tasks into steps.");
  });

  it("should write through a subagents root linked inside the home directory and skip its sweep", async () => {
    // A dotfiles checkout linked from inside the home directory: writes go
    // through the link, but `--delete` does not sweep through it, and the run
    // succeeds instead of failing after the writes land.
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const dotfilesAgentsDir = join(homeDir, "dotfiles", "claude-agents");
    const staleFile = join(dotfilesAgentsDir, "stale.md");
    await writeFileContent(
      join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "demo.md"),
      ["---", "name: demo", 'description: "Demo"', 'targets: ["*"]', "---", "Demo body."].join(
        "\n",
      ),
    );
    await writeFileContent(
      staleFile,
      ["---", "name: stale", 'description: "Stale"', "---", "Stale body."].join("\n"),
    );
    await ensureDir(join(homeDir, ".claude"));
    await symlink(
      dotfilesAgentsDir,
      join(homeDir, ".claude", "agents"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // NODE_ENV=test would suppress the warning in the child process.
    const { stderr } = await runGenerate({
      target: "claudecode",
      features: "subagents",
      global: true,
      deleteFiles: true,
      env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
    });

    expect(stderr).toContain("Skipping the orphan sweep");
    expect(stderr).toContain(join(".claude", "agents"));
    expect(await fileExists(staleFile)).toBe(true);
    expect(await readFileContent(join(dotfilesAgentsDir, "demo.md"))).toContain("Demo body.");
  });

  it("global matrix must cover every native global subagents tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: SubagentsProcessor,
      testedTargets: subagentsGlobalTargets.map((e) => e.target),
      global: true,
    });
  });

  it.each(subagentsGlobalTargets)(
    "should generate $target subagents in home directory",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const subagentContent = `---
root: true
name: planner
targets: ["*"]
description: "Plans implementation tasks"
amp:
  model: openai/gpt-5.5
---
You are the planner. Analyze files and create a plan.
`;
      await writeFileContent(
        join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
        subagentContent,
      );

      await runGenerate({
        target,
        features: "subagents",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      expect(generatedContent).toContain("planner");
      if (target === "vibe") {
        expect(generatedContent).toContain('system_prompt_id = "planner"');
        expect(await readFileContent(join(homeDir, ".vibe", "prompts", "planner.md"))).toContain(
          "Analyze files and create a plan.",
        );
      } else {
        expect(generatedContent).toContain("Analyze files and create a plan.");
      }
    },
  );

  it("should keep hand-written Bob global modes when generating", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const globalModesPath = join(homeDir, ".bob", "settings", "custom_modes.yaml");

    await writeFileContent(
      globalModesPath,
      [
        "customModes:",
        "  - slug: my-own",
        "    name: My Own",
        "    roleDefinition: Hand-written in Bob IDE.",
        "    groups:",
        "      - read",
        "  - slug: planner",
        "    name: Old Planner",
        "    roleDefinition: Stale copy.",
        "    groups:",
        "      - read",
        "",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      `---
root: true
name: planner
targets: ["bob"]
description: "Plans implementation tasks"
---
You are the planner.
`,
    );

    await runGenerate({
      target: "bob",
      features: "subagents",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const modes = (loadYaml(await readFileContent(globalModesPath)) as { customModes: unknown[] })
      .customModes;
    expect(modes).toEqual([
      expect.objectContaining({ slug: "my-own", roleDefinition: "Hand-written in Bob IDE." }),
      expect.objectContaining({ slug: "planner", roleDefinition: "You are the planner." }),
    ]);
  });

  it("should not delete the Bob global modes file with --delete and no bob subagent", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const globalModesPath = join(homeDir, ".bob", "settings", "custom_modes.yaml");
    const original = [
      "customModes:",
      "  - slug: my-own",
      "    name: My Own",
      "    roleDefinition: Hand-written in Bob IDE.",
      "    groups:",
      "      - read",
      "",
    ].join("\n");

    await writeFileContent(globalModesPath, original);
    await writeFileContent(
      join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      `---
root: true
name: planner
targets: ["claudecode"]
description: "Plans implementation tasks"
---
You are the planner.
`,
    );

    await runGenerate({
      target: "bob",
      features: "subagents",
      global: true,
      deleteFiles: true,
      env: { HOME_DIR: homeDir },
    });

    expect(await readFileContent(globalModesPath)).toBe(original);
  });

  it("should ignore non-root subagents in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // Setup: Create a root subagent and a non-root subagent
    const rootSubagentContent = `---
root: true
name: planner
targets: ["*"]
description: "Root subagent"
---
Root subagent body
`;
    const nonRootSubagentContent = `---
name: helper
targets: ["*"]
description: "Non-root subagent"
---
Non-root subagent body
`;
    await writeFileContent(
      join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      rootSubagentContent,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "helper.md"),
      nonRootSubagentContent,
    );

    // Execute: Generate subagents in global mode
    await runGenerate({
      target: "claudecode",
      features: "subagents",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Verify: root subagent content is present, non-root subagent content is absent
    const generatedContent = await readFileContent(
      join(homeDir, ".claude", "agents", "planner.md"),
    );
    expect(generatedContent).toContain("Root subagent body");
    expect(generatedContent).not.toContain("Non-root subagent body");
  });

  it("should import shared global Kimi subagents without overriding Kimi-specific agents", async () => {
    const homeDir = getHomeDir();
    const primaryAgent = [
      "---",
      "name: reviewer",
      'description: "Primary reviewer"',
      "---",
      "Primary Kimi-specific reviewer.",
    ].join("\n");
    const sharedDuplicate = [
      "---",
      "name: reviewer",
      'description: "Shared duplicate reviewer"',
      "---",
      "Lower-precedence shared reviewer.",
    ].join("\n");
    const sharedAgent = [
      "---",
      "name: shared-helper",
      'description: "Shared helper"',
      "---",
      "Shared global helper.",
    ].join("\n");

    await writeFileContent(join(homeDir, ".kimi-code", "agents", "reviewer.md"), primaryAgent);
    await writeFileContent(join(homeDir, ".agents", "agents", "reviewer.md"), sharedDuplicate);
    await writeFileContent(join(homeDir, ".agents", "agents", "shared-helper.md"), sharedAgent);

    await runImport({
      target: "kimi-code",
      features: "subagents",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const reviewer = await readFileContent(
      join(homeDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
    );
    expect(reviewer).toContain("Primary Kimi-specific reviewer");
    expect(reviewer).not.toContain("Lower-precedence shared reviewer");
    expect(
      await readFileContent(
        join(homeDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "shared-helper.md"),
      ),
    ).toContain("Shared global helper");
  });
});

// OpenHands skips README.md in its agents directories and names an agent
// without `name` after its file, so rulesync neither imports nor deletes a
// README and imports a name-less agent under its file name.
describe("E2E: subagents (openhands)", () => {
  const agentsDir = join(".openhands", "agents");
  const readme = "# Our agents\n";
  const namelessAgent = "---\ndescription: Reviews code\n---\n\nReview the diff.\n";
  const rulesyncSubagent =
    "---\ntargets: ['*']\nname: planner\ndescription: Plans work\n---\n\nPlan.\n";

  describe("project mode", () => {
    const { getTestDir } = useTestDirectory();

    it("imports a name-less agent and skips README.md", async () => {
      const testDir = getTestDir();
      await writeFileContent(join(testDir, agentsDir, "README.md"), readme);
      await writeFileContent(join(testDir, agentsDir, "reviewer.md"), namelessAgent);

      await runImport({ target: "openhands", features: "subagents" });

      const imported = await readFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
      );
      expect(imported).toContain("name: reviewer");
      expect(imported).toContain("Review the diff.");
      expect(
        await fileExists(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "README.md")),
      ).toBe(false);
    });

    it("keeps README.md on --delete", async () => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
        rulesyncSubagent,
      );
      await writeFileContent(join(testDir, agentsDir, "README.md"), readme);
      await writeFileContent(
        join(testDir, agentsDir, "orphan.md"),
        "---\nname: orphan\n---\n\nX\n",
      );

      for (let run = 0; run < 2; run++) {
        await runGenerate({ target: "openhands", features: "subagents", deleteFiles: true });

        expect(await readFileContent(join(testDir, agentsDir, "README.md"))).toBe(readme);
        expect(await fileExists(join(testDir, agentsDir, "orphan.md"))).toBe(false);
        expect(await fileExists(join(testDir, agentsDir, "planner.md"))).toBe(true);
      }
    });
  });

  describe("global mode", () => {
    const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

    it("imports a name-less agent and skips README.md", async () => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      await writeFileContent(join(homeDir, agentsDir, "README.md"), readme);
      await writeFileContent(join(homeDir, agentsDir, "reviewer.md"), namelessAgent);

      await runImport({
        target: "openhands",
        features: "subagents",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const imported = await readFileContent(
        join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
      );
      expect(imported).toContain("name: reviewer");
      expect(
        await fileExists(join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "README.md")),
      ).toBe(false);
    });

    it("keeps README.md on --delete", async () => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      await writeFileContent(
        join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
        rulesyncSubagent,
      );
      await writeFileContent(join(homeDir, agentsDir, "README.md"), readme);
      await writeFileContent(
        join(homeDir, agentsDir, "orphan.md"),
        "---\nname: orphan\n---\n\nX\n",
      );

      for (let run = 0; run < 2; run++) {
        await runGenerate({
          target: "openhands",
          features: "subagents",
          global: true,
          deleteFiles: true,
          env: { HOME_DIR: homeDir },
        });

        expect(await readFileContent(join(homeDir, agentsDir, "README.md"))).toBe(readme);
        expect(await fileExists(join(homeDir, agentsDir, "orphan.md"))).toBe(false);
        expect(await fileExists(join(homeDir, agentsDir, "planner.md"))).toBe(true);
      }
    });
  });
});

describe("E2E: subagents (warpfactory)", () => {
  const { getTestDir } = useTestDirectory();

  it("should write a worker, keep hand-written workers with --delete, and import it back", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
      [
        "---",
        "name: reviewer",
        "description: Reviews pull requests",
        "warpfactory:",
        "  workerRole: REVIEW",
        "  model: auto",
        "---",
        "Review every pull request.",
        "",
      ].join("\n"),
    );
    // The factory's foreman is hand-written and has no rulesync source.
    const foreman = join(testDir, "factory", "workers", "foreman", "worker.md");
    await writeFileContent(foreman, "---\nworkerRole: FOREMAN\n---\nRoute the work.\n");

    await runGenerate({ target: "warpfactory", features: "subagents", deleteFiles: true });

    const worker = await readFileContent(
      join(testDir, "factory", "workers", "reviewer", "worker.md"),
    );
    // The worker is named by its directory: no `name` key is written.
    expect(loadYaml(worker.split("---")[1] ?? "")).toEqual({
      description: "Reviews pull requests",
      workerRole: "REVIEW",
      model: "auto",
    });
    expect(worker).toContain("Review every pull request.");
    expect(await readFileContent(foreman)).toContain("Route the work.");

    await removeFile(join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"));
    await runImport({ target: "warpfactory", features: "subagents" });

    const imported = await readFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "reviewer.md"),
    );
    expect(imported).toContain("name: reviewer");
    expect(imported).toContain("workerRole: REVIEW");
  });
});
