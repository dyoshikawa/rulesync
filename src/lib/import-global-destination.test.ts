import { readdir, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { importCommand } from "../cli/commands/import.js";
import { ConfigResolver } from "../config/config-resolver.js";
import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { toolMcpFactories } from "../features/mcp/mcp-processor.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { generate } from "../index.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import type { Feature } from "../types/features.js";
import { ErrorCodes } from "../types/json-output.js";
import type { ToolTarget } from "../types/tool-targets.js";
import {
  directoryExists,
  ensureDir,
  fileExists,
  readFileContent,
  removeDirectory,
  toPosixPath,
  writeFileContent,
} from "../utils/file.js";
import { convertFromTool } from "./convert.js";
import { importFromTool } from "./import.js";

/** Runs a global import with the real processors and returns its warnings. */
async function importGlobally(params: { tool: ToolTarget; features: Feature[] }) {
  const logger = createMockLogger();
  const config = await ConfigResolver.resolve({
    targets: [params.tool],
    features: params.features,
    global: true,
  });
  const result = await importFromTool({ config, tool: params.tool, logger });
  return { result, warnings: logger.warn.mock.calls.map(([message]) => String(message)) };
}

describe("import destination", () => {
  let projectDir: string;
  let homeDir: string;
  let cleanups: (() => Promise<void>)[];

  beforeEach(async () => {
    const project = await setupTestDirectory();
    const home = await setupTestDirectory({ home: true });
    projectDir = project.testDir;
    homeDir = home.testDir;
    cleanups = [project.cleanup, home.cleanup];
    vi.stubEnv("HOME_DIR", homeDir);
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const cleanup of cleanups) await cleanup();
  });

  const mcpRoots = [
    { tool: "aiderdesk", global: true, content: "[1]" },
    { tool: "augmentcode-plugin", global: false, content: "[1]" },
    { tool: "claudecode", global: false, content: "[1]" },
    { tool: "claudecode", global: true, content: "[1]" },
    { tool: "claudecode-legacy", global: false, content: "[1]" },
    { tool: "claudecode-plugin", global: false, content: "[1]" },
    { tool: "codebuff", global: true, content: "[1]" },
    { tool: "copilot", global: true, content: "[1]" },
    { tool: "copilotcli", global: false, content: "[1]" },
    { tool: "cursor", global: false, content: "[1]" },
    { tool: "cursor", global: true, content: '"x"' },
    { tool: "deepagents", global: false, content: "3" },
    { tool: "devin", global: false, content: "[1]" },
    { tool: "devin-plugin", global: false, content: "[1]" },
    { tool: "goose", global: false, content: "[1]" },
    { tool: "kimi-code-plugin", global: false, content: "[1]" },
    { tool: "kimi-code", global: false, content: "[1]" },
    { tool: "kiro-cli", global: true, content: "[1]" },
    { tool: "opencode", global: false, content: "// comment\nnull" },
    { tool: "qwencode", global: false, content: "[1]" },
    { tool: "roo", global: false, content: "[1]" },
    { tool: "warp", global: false, content: "[1]" },
    { tool: "warpcli", global: true, content: "[1]" },
    { tool: "zoocode", global: false, content: "[1]" },
  ] as const;

  it.each(mcpRoots)(
    "preserves existing MCP servers for $tool (global: $global) with root $content",
    async ({ tool, global, content }) => {
      const logger = createMockLogger();
      const root = global ? homeDir : projectDir;
      const source = join(root, RULESYNC_MCP_RELATIVE_FILE_PATH);
      const existing = '// keep\n{"mcpServers":{"keep":{"command":"echo"}}}\n';
      const paths = toolMcpFactories.get(tool)!.class.getSettablePaths({ global });
      const relativePath = join(paths.relativeDirPath, paths.relativeFilePath);
      await writeFileContent(source, existing);
      await writeFileContent(join(root, relativePath), content);

      await expect(
        importCommand(logger, { targets: [tool], features: ["mcp"], global }),
      ).rejects.toMatchObject({ code: ErrorCodes.IMPORT_FAILED, exitCode: 1 });

      expect(logger.error.mock.calls.map(([message]) => toPosixPath(String(message)))).toEqual([
        expect.stringContaining(toPosixPath(relativePath)),
      ]);
      expect(await readFileContent(source)).toBe(existing);
    },
  );

  it.each([
    { name: "a string that is a brace", content: '"{"', refused: true },
    { name: "an empty string", content: '""', refused: true },
    { name: "arrays in arrays", content: "[".repeat(5000) + "]".repeat(5000), refused: true },
    { name: "a byte order mark and an object", content: "\uFEFF {}", refused: false },
  ])("checks the root of an MCP file with $name", async ({ content, refused }) => {
    const source = join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH);
    const existing = '{"mcpServers":{"keep":{"command":"echo"}}}';
    await writeFileContent(source, existing);
    await writeFileContent(join(projectDir, ".cursor", "mcp.json"), content);

    const importing = importCommand(createMockLogger(), { targets: ["cursor"], features: ["mcp"] });
    await (refused
      ? expect(importing).rejects.toMatchObject({ code: ErrorCodes.IMPORT_FAILED })
      : importing);
    expect((await readFileContent(source)) === existing).toBe(refused);
  });

  it.each([
    {
      name: "starts with a no-break space",
      content: '\u00A0{mcp:{servers:{demo:{command:"echo"}}}}',
    },
    {
      name: "ends a comment with a line separator",
      content: '// servers\u2028{\n mcp:{servers:{demo:{command:"echo"}}}}',
    },
  ])("imports OpenClaw servers from JSON5 that $name", async ({ content }) => {
    await writeFileContent(join(homeDir, ".openclaw", "openclaw.json"), content);

    await importCommand(createMockLogger(), {
      targets: ["openclaw"],
      features: ["mcp"],
      global: true,
    });

    expect(await readFileContent(join(homeDir, RULESYNC_MCP_RELATIVE_FILE_PATH))).toContain("demo");
  });

  it.each([false, true])("keeps hooks when there are no settings (global: %s)", async (global) => {
    const root = global ? homeDir : projectDir;
    const source = join(root, RULESYNC_HOOKS_RELATIVE_FILE_PATH);
    const existing = '// keep\n{"hooks":{"sessionStart":[{"command":"echo keep"}]}}\n';
    for (const tool of ["claudecode", "factorydroid", "qwencode"] as const) {
      const logger = createMockLogger();
      await writeFileContent(source, existing);

      await importCommand(logger, { targets: [tool], features: ["hooks"], global });

      expect(logger.warn).toHaveBeenCalledWith(
        `No hooks files found for ${tool}. Skipping import.`,
      );
      expect(await readFileContent(source)).toBe(existing);
    }
  });

  it("imports the other features after refusing an MCP root", async () => {
    const logger = createMockLogger();
    await writeFileContent(join(projectDir, ".mcp.json"), "[1]");
    await writeFileContent(
      join(projectDir, ".claude", "settings.json"),
      '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo start"}]}]}}',
    );

    await expect(
      importCommand(logger, { targets: ["claudecode"], features: ["mcp", "hooks"] }),
    ).rejects.toMatchObject({ code: ErrorCodes.IMPORT_FAILED, exitCode: 1 });

    expect(await readFileContent(join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH))).toContain(
      "echo start",
    );
  });

  it.each([
    { fromTool: "cursor", path: ".cursor/mcp.json" },
    { fromTool: "qwencode", path: ".qwen/settings.json" },
  ] as const)(
    "refuses conversion of a non-object MCP root in $path",
    async ({ fromTool, path }) => {
      const logger = createMockLogger();
      const destination = join(projectDir, ".mcp.json");
      const existing = '{"mcpServers":{"keep":{"command":"echo"}}}';
      await writeFileContent(destination, existing);
      await writeFileContent(join(projectDir, path), "[1]");

      const config = await ConfigResolver.resolve({ targets: [fromTool], features: ["mcp"] });
      const result = await convertFromTool({
        config,
        fromTool,
        toTools: ["claudecode"],
        logger,
      });

      expect(result.loadFailures).toMatchObject([{ features: ["mcp"] }]);
      expect(toPosixPath(result.loadFailures?.[0]?.reason ?? "")).toContain(path);
      expect(await readFileContent(destination)).toBe(existing);
    },
  );

  const matrix = [
    ...RulesProcessor.getToolTargets({ global: true }).map((tool) => ({
      tool,
      feature: "rules" as const,
      sourceDir: RULESYNC_RULES_RELATIVE_DIR_PATH,
    })),
    // Amp's subagents are a generated plugin file that import does not read.
    ...SubagentsProcessor.getToolTargets({ global: true })
      .filter((tool) => tool !== "amp")
      .map((tool) => ({
        tool,
        feature: "subagents" as const,
        sourceDir: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      })),
  ];

  it.each(matrix)(
    "writes $tool $feature only under the home directory",
    async ({ tool, feature, sourceDir }) => {
      const projectSource = join(projectDir, RULESYNC_RELATIVE_DIR_PATH);
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
        '---\nroot: true\ntargets: ["*"]\n---\n# Overview\n',
      );
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        '---\nroot: false\ntargets: ["*"]\n---\nUse tabs.\n',
      );
      await writeFileContent(
        join(projectDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
        '---\nname: planner\ntargets: ["*"]\ndescription: Plans\n---\nMake a plan.\n',
      );
      await generate({ targets: [tool], features: [feature], global: true });
      await removeDirectory(projectSource);

      await importGlobally({ tool, features: [feature] });

      expect(await readdir(join(homeDir, sourceDir))).not.toEqual([]);
      expect(await directoryExists(projectSource)).toBe(false);
    },
  );

  it.each([false, true])(
    "checks global Kimi Code command ownership (destination configured: %s)",
    async (destinationConfigured) => {
      const source = join(projectDir, ".rulesync");
      const destination = join(homeDir, ".rulesync");
      const inputRoots = destinationConfigured ? [destination, source] : [source];
      await writeFileContent(
        join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ global: true, inputRoots }),
      );
      await writeFileContent(
        join(source, "commands", "deploy.md"),
        '---\ntargets: ["kimi-code"]\n---\nDeploy.\n',
      );
      await writeFileContent(
        join(destination, "commands", "deploy.md"),
        '---\ntargets: ["claudecode"]\n---\nDeploy in Claude.\n',
      );
      await generate({ targets: ["kimi-code"], features: ["commands"], global: true });
      await writeFileContent(
        join(destination, "commands", "review.md"),
        '---\ntargets: ["kimi-code"]\n---\nReview.\n',
      );
      if (destinationConfigured) {
        await writeFileContent(
          join(source, "commands", "review.md"),
          '---\ntargets: ["claudecode"]\n---\nReview in Claude.\n',
        );
      }
      await writeFileContent(
        join(homeDir, ".kimi-code", "skills", "review", "SKILL.md"),
        "---\nname: review\ndescription: Review\n---\nReview.\n",
      );

      expect(await fileExists(join(homeDir, ".kimi-code", "skills", "deploy", "SKILL.md"))).toBe(
        true,
      );
      const { result } = await importGlobally({ tool: "kimi-code", features: ["skills"] });

      expect(result.skillsCount).toBe(destinationConfigured ? 1 : 0);
      expect(await fileExists(join(destination, "skills", "deploy", "SKILL.md"))).toBe(false);
      expect(await fileExists(join(destination, "skills", "review", "SKILL.md"))).toBe(
        destinationConfigured,
      );
    },
  );

  it("checks the destination when a missing input root differs from it only in case", async () => {
    await writeFileContent(
      join(projectDir, ".rulesync", "commands", "deploy.md"),
      '---\ntargets: ["kimi-code"]\n---\nDeploy.\n',
    );
    await writeFileContent(
      join(projectDir, ".kimi-code", "skills", "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: Deploy\n---\nDeploy.\n",
    );
    const tool = "kimi-code";
    const config = await ConfigResolver.resolve({
      targets: [tool],
      features: ["skills"],
      inputRoots: [".Rulesync"],
    });

    const result = await importFromTool({ config, tool, logger: createMockLogger() });

    expect(result.skillsCount).toBe(0);
  });

  it("imports a project skill that takes precedence over the destination's command", async () => {
    const skill = '---\nname: deploy\ndescription: Deploy\ntargets: ["*"]\n---\nDeploy.\n';
    await writeFileContent(
      join(projectDir, ".rulesync", "commands", "deploy.md"),
      '---\ntargets: ["*"]\n---\nDeploy command.\n',
    );
    await writeFileContent(
      join(projectDir, ".rulesync.local", "skills", "deploy", "SKILL.md"),
      skill,
    );
    await writeFileContent(join(projectDir, ".agents", "skills", "deploy", "SKILL.md"), skill);
    const tool = "antigravity-ide";
    const config = await ConfigResolver.resolve({
      targets: [tool],
      features: ["skills"],
      inputRoots: [".rulesync", ".rulesync.local"],
    });

    const result = await importFromTool({ config, tool, logger: createMockLogger() });

    expect(result.skillsCount).toBe(1);
    expect(await fileExists(join(projectDir, ".rulesync", "skills", "deploy", "SKILL.md"))).toBe(
      true,
    );
  });

  describe("a skill of the sources named like a command of the destination", () => {
    const SKILL = '---\nname: deploy\ndescription: Deploy\ntargets: ["*"]\n---\nDeploy skill.\n';
    const toolSkill = (body: string) => `---\nname: deploy\ndescription: Deploy\n---\n${body}\n`;
    const importWithSources = async (tool: ToolTarget) => {
      const logger = createMockLogger();
      const config = await ConfigResolver.resolve({
        targets: [tool],
        features: ["skills"],
        inputRoots: ["shared"],
      });
      const result = await importFromTool({ config, tool, logger });
      return { result, warnings: logger.warn.mock.calls.map(([message]) => String(message)) };
    };
    const imported = () => join(projectDir, ".rulesync", "skills", "deploy", "SKILL.md");

    it.each([
      ["antigravity-ide", ".agents"],
      ["copilot", ".github"],
      ["kimi-code", ".kimi-code"],
    ] as const)("imports the %s skill, but not the command's output", async (tool, dir) => {
      const toolFile = join(projectDir, dir, "skills", "deploy", "SKILL.md");
      await writeFileContent(join(projectDir, "shared", "skills", "deploy", "SKILL.md"), SKILL);
      await writeFileContent(
        join(projectDir, ".rulesync", "commands", "deploy.md"),
        '---\ntargets: ["*"]\n---\nDeploy command.\n',
      );

      await writeFileContent(toolFile, toolSkill("Deploy command."));
      expect((await importWithSources(tool)).result.skillsCount).toBe(0);

      await writeFileContent(toolFile, toolSkill("Deploy skill, edited."));
      const { result, warnings } = await importWithSources(tool);
      expect(result.skillsCount).toBe(1);
      expect(warnings).toEqual([]);
      expect(await readFileContent(imported())).toContain("Deploy skill, edited.");
    });

    it.each([
      ["the skill is not written there", SKILL.replace('"*"', '"claudecode"'), "Deploy command.\n"],
      ["the command cannot be read", SKILL, undefined],
    ])("leaves the directory out when %s", async (_name, skill, body) => {
      await writeFileContent(join(projectDir, "shared", "skills", "deploy", "SKILL.md"), skill);
      await writeFileContent(
        join(projectDir, ".rulesync", "commands", "deploy.md"),
        body === undefined ? "No frontmatter.\n" : `---\ntargets: ["*"]\n---\n${body}`,
      );
      await writeFileContent(
        join(projectDir, ".github", "skills", "deploy", "SKILL.md"),
        toolSkill("Mine."),
      );

      const { result, warnings } = await importWithSources("copilot");

      expect(result.skillsCount).toBe(0);
      expect(warnings.join("\n")).toContain("its name belongs to the command");
    });

    it.each([
      ["antigravity-ide", ".agents"],
      ["zed", ".agents"],
      ["copilot", ".github"],
      ["kimi-code", ".kimi-code"],
    ] as const)(
      "keeps the destination's skill when generate reads a %s command of its name",
      async (tool, dir) => {
        const source = SKILL.replace("Deploy skill.", "MY SKILL SOURCE");
        await writeFileContent(imported(), source);
        await writeFileContent(
          join(projectDir, "shared", "commands", "deploy.md"),
          '---\ntargets: ["*"]\n---\nVersion 2.\n',
        );
        await writeFileContent(
          join(projectDir, dir, "skills", "deploy", "SKILL.md"),
          "---\nname: deploy\ndescription: d\ndisable-model-invocation: true\n---\nVersion 1.\n",
        );

        const { result, warnings } = await importWithSources(tool);

        expect(result.skillsCount).toBe(0);
        expect(warnings.join("\n")).toContain("does not hold what that command generates");
        expect(await readFileContent(imported())).toBe(source);
      },
    );

    it("keeps the home skill when a project command was edited since", async () => {
      const source = SKILL.replace("Deploy skill.", "MY SKILL SOURCE");
      const homeSkill = join(homeDir, ".rulesync", "skills", "deploy", "SKILL.md");
      const command = join(projectDir, ".rulesync", "commands", "deploy.md");
      await writeFileContent(homeSkill, source);
      await writeFileContent(command, '---\ntargets: ["copilot"]\n---\nVersion 1.\n');
      await generate({ targets: ["copilot"], features: ["commands"], global: true });
      await writeFileContent(command, '---\ntargets: ["copilot"]\n---\nVersion 2.\n');

      const { warnings } = await importGlobally({ tool: "copilot", features: ["skills"] });

      expect(warnings.join("\n")).toContain("does not hold what that command generates");
      expect(await readFileContent(homeSkill)).toBe(source);
    });

    it("leaves the directory out when the sources have a command and a skill of its name", async () => {
      await writeFileContent(join(projectDir, "shared", "skills", "deploy", "SKILL.md"), SKILL);
      await writeFileContent(
        join(projectDir, "shared", "commands", "deploy.md"),
        '---\ntargets: ["*"]\n---\nVersion 2.\n',
      );
      await writeFileContent(
        join(projectDir, ".kimi-code", "skills", "deploy", "SKILL.md"),
        toolSkill("Version 1."),
      );

      expect((await importWithSources("kimi-code")).result.skillsCount).toBe(0);
    });

    it("leaves out the outdated output of a codexcli command", async () => {
      await writeFileContent(join(projectDir, "shared", "skills", "deploy", "SKILL.md"), SKILL);
      await writeFileContent(
        join(projectDir, ".rulesync", "commands", "deploy.md"),
        '---\ntargets: ["codexcli"]\n---\nDeploy command.\n',
      );
      const dir = join(projectDir, ".agents", "skills", "deploy");
      await writeFileContent(join(dir, "SKILL.md"), toolSkill("Old command."));
      await writeFileContent(
        join(dir, "agents", "openai.yaml"),
        '# Generated by Rulesync from the command "deploy"\npolicy: {}\n',
      );

      expect((await importWithSources("codexcli")).result.skillsCount).toBe(0);
    });
  });

  it.each([
    ["factorydroid", join(".factory", "mcp.json"), join(".factory", "skills")],
    ["trae", join(".trae", "mcp.json"), join(".trae", "skills")],
    ["gitlabduo", join(".gitlab", "duo", "mcp.json"), join(".agents", "skills")],
    ["junie", join(".junie", "mcp", "mcp.json"), join(".junie", "skills")],
    ["aiassistant", join(".ai", "mcp", "mcp.json"), join(".agents", "skills")],
    ["fx", join(".fx", "mcp.json"), join(".fx", "skills")],
  ] as const)(
    "names a wrongly typed MCP file of %s (%s) and imports the skills",
    async (tool, mcpPath, skillsDir) => {
      const global = tool === "fx";
      const root = global ? homeDir : projectDir;
      const skillPath = join("example", "SKILL.md");
      const existingMcp = join(root, RULESYNC_MCP_RELATIVE_FILE_PATH);
      const existing = '{"mcpServers":{"keep":{"command":"echo"}}}';
      await writeFileContent(existingMcp, existing);
      await writeFileContent(join(root, mcpPath), "[1]");
      await writeFileContent(
        join(root, skillsDir, skillPath),
        "---\nname: example\ndescription: A valid skill\n---\nA valid skill body.\n",
      );
      const logger = createMockLogger();
      const config = await ConfigResolver.resolve({
        targets: [tool],
        features: ["mcp", "skills"],
        global,
      });

      const result = await importFromTool({ config, tool, logger });

      const namedFile = mcpPath.split("\\").join("/");
      expect(result.loadFailures).toEqual([
        { reason: expect.stringContaining(namedFile), features: ["mcp"] },
      ]);
      expect(result).toMatchObject({ mcpCount: 0, skillsCount: 1 });
      expect(await readFileContent(existingMcp)).toBe(existing);
      expect(
        await readFileContent(join(root, RULESYNC_SKILLS_RELATIVE_DIR_PATH, skillPath)),
      ).toContain("A valid skill body.");
    },
  );

  it("reports an unsafe MCP destination as a write path failure", async () => {
    const content = '{"mcpServers":{"keep":{"command":"echo"}}}';
    const existing = join(projectDir, "existing.json");
    const destination = join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH);
    await writeFileContent(existing, content);
    await ensureDir(join(projectDir, RULESYNC_RELATIVE_DIR_PATH));
    await symlink(existing, destination, "file");
    await writeFileContent(join(projectDir, ".factory", "mcp.json"), '{"mcpServers":{}}');
    const logger = createMockLogger();
    const config = await ConfigResolver.resolve({ targets: ["factorydroid"], features: ["mcp"] });

    await expect(importFromTool({ config, tool: "factorydroid", logger })).rejects.toThrow(
      /Refusing to write through a symbolic link: .*mcp\.jsonc/,
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(await readFileContent(existing)).toBe(content);
  });

  it("converts an MCP server that the import check refuses", async () => {
    const mcp = { mcpServers: { s: { command: "x", env: { PORT: 1 } } } };
    await writeFileContent(join(projectDir, ".factory", "mcp.json"), JSON.stringify(mcp));
    const config = await ConfigResolver.resolve({ targets: ["factorydroid"], features: ["mcp"] });

    const result = await convertFromTool({
      config,
      fromTool: "factorydroid",
      toTools: ["claudecode"],
      logger: createMockLogger(),
    });

    expect(result.loadFailures).toBeUndefined();
    expect(JSON.parse(await readFileContent(join(projectDir, ".mcp.json")))).toMatchObject(mcp);
  });

  it.each(["[1]", "{}", '{"mcpServers":[]}'])(
    "names an MCP source with the content %s and converts the skills",
    async (content) => {
      await writeFileContent(join(projectDir, ".factory", "mcp.json"), content);
      await writeFileContent(
        join(projectDir, ".factory", "skills", "example", "SKILL.md"),
        "---\nname: example\ndescription: A valid skill\n---\nA valid skill body.\n",
      );
      const config = await ConfigResolver.resolve({
        targets: ["factorydroid"],
        features: ["mcp", "skills"],
      });

      const result = await convertFromTool({
        config,
        fromTool: "factorydroid",
        toTools: ["claudecode"],
        logger: createMockLogger(),
      });

      expect(result).toMatchObject({ mcpCount: 0, skillsCount: 1 });
      expect(result.loadFailures).toEqual([
        { reason: expect.stringContaining(".factory/mcp.json"), features: ["mcp"] },
      ]);
      expect(await fileExists(join(projectDir, ".mcp.json"))).toBe(false);
      expect(
        await readFileContent(join(projectDir, ".claude", "skills", "example", "SKILL.md")),
      ).toContain("A valid skill body.");
    },
  );

  it.each(['{"mcpServers":{"s":null}}', '{"mcpServers":{"s":[]}}', '{"mcpServers":{"s":"cmd"}}'])(
    "names the file and server when an MCP server is %s and converts the skills",
    async (content) => {
      await writeFileContent(join(projectDir, ".factory", "mcp.json"), content);
      await writeFileContent(
        join(projectDir, ".factory", "skills", "example", "SKILL.md"),
        "---\nname: example\ndescription: A valid skill\n---\nA valid skill body.\n",
      );
      const config = await ConfigResolver.resolve({
        targets: ["factorydroid"],
        features: ["mcp", "skills"],
      });

      const result = await convertFromTool({
        config,
        fromTool: "factorydroid",
        toTools: ["claudecode"],
        logger: createMockLogger(),
      });

      expect(result).toMatchObject({ mcpCount: 0, skillsCount: 1 });
      expect(result.loadFailures).toEqual([
        { reason: expect.stringContaining(".factory/mcp.json"), features: ["mcp"] },
      ]);
      expect(result.loadFailures?.[0]?.reason).toContain('"s"');
      expect(await fileExists(join(projectDir, ".mcp.json"))).toBe(false);
      expect(
        await readFileContent(join(projectDir, ".claude", "skills", "example", "SKILL.md")),
      ).toContain("A valid skill body.");
    },
  );

  it.each(["import", "convert"] as const)(
    "goes on with the other features of an %s when commands/ is a broken link",
    async (operation) => {
      await ensureDir(join(projectDir, ".rulesync"));
      await symlink(
        join(projectDir, "missing"),
        join(projectDir, ".rulesync", "commands"),
        process.platform === "win32" ? "junction" : "dir",
      );
      for (const name of ["one", "two"]) {
        await writeFileContent(
          join(projectDir, ".github", "skills", name, "SKILL.md"),
          `---\nname: ${name}\ndescription: d\n---\nBody.\n`,
        );
      }
      await writeFileContent(
        join(projectDir, ".github", "hooks", "copilot-hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ type: "command", bash: "echo hi" }] },
        }),
      );
      const logger = createMockLogger();
      const config = await ConfigResolver.resolve({
        targets: ["copilot"],
        features: ["skills", "hooks"],
      });

      const result =
        operation === "import"
          ? await importFromTool({ config, tool: "copilot", logger })
          : await convertFromTool({
              config,
              fromTool: "copilot",
              toTools: ["claudecode"],
              logger,
            });

      expect(result.skillsCount).toBe(0);
      expect(result.hooksCount).toBe(1);
      expect(result.loadFailures).toEqual([
        {
          reason: expect.stringContaining("is a symbolic link whose target does not exist"),
          features: ["skills"],
        },
      ]);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls.join("\n")).not.toContain("No skill");
    },
  );

  it.each([
    [
      "flat skill",
      "kimi-code",
      join(".kimi-code", "skills"),
      join(".kimi-code", "skills", "foo.md"),
    ],
    [
      "skill of a later root",
      "gitlabduo",
      join(".agents", "skills"),
      join("skills", "foo", "SKILL.md"),
    ],
  ] as const)(
    "imports no %s in place of a directory it cannot decide on",
    async (_name, tool, dir, shadowed) => {
      const source = '---\nname: foo\ndescription: d\ntargets: ["*"]\n---\nMine.\n';
      const sourceFile = join(projectDir, ".rulesync", "skills", "foo", "SKILL.md");
      await writeFileContent(sourceFile, source);
      await symlink(
        join(projectDir, "missing"),
        join(projectDir, ".rulesync", "commands"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const copy = "---\nname: foo\ndescription: d\n---\nShadowed.\n";
      await writeFileContent(join(projectDir, dir, "foo", "SKILL.md"), source);
      await writeFileContent(join(projectDir, shadowed), copy);
      const config = await ConfigResolver.resolve({ targets: [tool], features: ["skills"] });

      const result = await importFromTool({ config, tool, logger: createMockLogger() });

      expect(result.skillsCount).toBe(0);
      expect(result.loadFailures).toHaveLength(1);
      expect(await readFileContent(sourceFile)).toBe(source);
    },
  );

  describe("warning about the directory generate reads", () => {
    const HINT = "The imported sources are in";

    beforeEach(async () => {
      await writeFileContent(join(homeDir, ".claude", "CLAUDE.md"), "# Global\n");
    });

    const findHint = (warnings: string[]) => warnings.find((message) => message.includes(HINT));

    it("sends an ordinary project to the home directory", async () => {
      const { warnings } = await importGlobally({ tool: "claudecode", features: ["rules"] });

      const warning = findHint(warnings);
      expect(warning).toContain(`${HINT} ${join(homeDir, ".rulesync")}, which`);
      expect(warning).toContain(`Run \`rulesync generate --global\` from ${homeDir} to use them.`);
      expect(warning).toContain("would remove the tool files just imported");
      expect(warning).not.toContain("move the imported files");
      expect(warning).not.toContain("--input-roots");
    });

    it.each([
      { name: "a directory of global sources", inHome: false },
      { name: "a home directory whose configuration reads elsewhere", inHome: true },
    ])("asks to move the files into the sources read by $name", async ({ inHome }) => {
      const cwd = inHome ? homeDir : projectDir;
      vi.mocked(process.cwd).mockReturnValue(cwd);
      await writeFileContent(
        join(cwd, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify(inHome ? { inputRoots: ["shared"] } : { global: true }),
      );

      const { warnings } = await importGlobally({ tool: "claudecode", features: ["rules"] });

      const warning = findHint(warnings);
      expect(warning).toContain(`${HINT} ${join(homeDir, ".rulesync")}, but`);
      expect(warning).toContain(`reads ${join(cwd, inHome ? "shared" : ".rulesync")}.`);
      expect(warning).toContain("move the imported files there, merging the hooks, permissions");
      expect(warning).toContain("--dry-run");
      expect(warning).not.toContain("--global");
      expect(warning).not.toContain("--input-roots");
    });

    it("warns once per run, and again when the sources were already imported", async () => {
      await writeFileContent(join(homeDir, ".claude", "commands", "a.md"), "Do it.\n");
      const params = { tool: "claudecode" as const, features: ["rules", "commands"] as Feature[] };

      const first = await importGlobally(params);
      const second = await importGlobally(params);

      expect(first.warnings.filter((message) => message.includes(HINT))).toHaveLength(1);
      expect(second.result.rulesCount + second.result.commandsCount).toBe(0);
      expect(second.warnings.filter((message) => message.includes(HINT))).toHaveLength(1);
    });

    it("does not warn when nothing was imported", async () => {
      const { warnings } = await importGlobally({ tool: "codexcli", features: ["rules"] });

      expect(warnings.join("\n")).not.toContain(HINT);
    });

    it("does not warn from the home directory", async () => {
      vi.mocked(process.cwd).mockReturnValue(homeDir);

      const { result, warnings } = await importGlobally({
        tool: "claudecode",
        features: ["rules"],
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings.join("\n")).not.toContain(HINT);
    });

    it("does not warn when the current .rulesync links to the home one", async () => {
      await ensureDir(join(homeDir, ".rulesync"));
      await symlink(
        join(homeDir, ".rulesync"),
        join(projectDir, ".rulesync"),
        process.platform === "win32" ? "junction" : "dir",
      );

      const { result, warnings } = await importGlobally({
        tool: "claudecode",
        features: ["rules"],
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings.join("\n")).not.toContain(HINT);
    });

    it.each([
      { name: "warns when no configured input root is the home one", includeHome: false },
      { name: "does not warn when one configured input root is the home one", includeHome: true },
    ])("$name", async ({ includeHome }) => {
      const shared = join(projectDir, "shared");
      const inputRoots = includeHome ? [shared, join(homeDir, ".rulesync")] : [shared];
      await writeFileContent(
        join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ inputRoots }),
      );

      const { result, warnings } = await importGlobally({
        tool: "claudecode",
        features: ["rules"],
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings.some((message) => message.includes(HINT))).toBe(!includeHome);
    });
  });

  describe("duplication checks from another directory", () => {
    it("warns about rules in ~/.rulesync that are already folded into the root file", async () => {
      await writeFileContent(
        join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        '---\nroot: false\ntargets: ["*"]\n---\nUse tabs.\n',
      );
      await writeFileContent(join(homeDir, ".codex", "AGENTS.md"), "# Root\n\nUse tabs.\n");

      const { warnings } = await importGlobally({ tool: "codexcli", features: ["rules"] });

      expect(warnings.some((message) => message.includes("style.md in your home directory"))).toBe(
        true,
      );
    });

    it("does not warn about rules of the current directory", async () => {
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
        '---\nroot: false\ntargets: ["*"]\n---\nUse tabs.\n',
      );
      await writeFileContent(join(homeDir, ".codex", "AGENTS.md"), "# Root\n");

      const { warnings } = await importGlobally({ tool: "codexcli", features: ["rules"] });

      expect(warnings.some((message) => message.includes("style.md"))).toBe(false);
    });

    it("skips a loop.md written from loop rules in ~/.rulesync", async () => {
      await writeFileContent(
        join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop-ci.md"),
        '---\ntargets: ["claudecode"]\nclaudecode:\n  channel: loop\n---\nCheck CI.\n',
      );
      await writeFileContent(join(homeDir, ".claude", "CLAUDE.md"), "# Global\n");
      await writeFileContent(join(homeDir, ".claude", "loop.md"), "Check CI.\n");

      const { result, warnings } = await importGlobally({
        tool: "claudecode",
        features: ["rules"],
      });

      expect(result.rulesCount).toBe(1);
      expect(warnings.join("\n")).toContain("These rules are in your home directory.");
      expect(await fileExists(join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop.md"))).toBe(
        false,
      );
    });
  });
});
