import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AMP_CHECKS_PROJECT_DIR } from "../../constants/amp-paths.js";
import {
  RULESYNC_CHECKS_RELATIVE_DIR_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, readFileContent, writeFileContent } from "../../utils/file.js";
import { ConsoleLogger } from "../../utils/logger.js";
import { renderCodexReviewSection } from "../shared/codex-review-section.js";
import { AmpCheck } from "./amp-check.js";
import { ChecksProcessor } from "./checks-processor.js";
import { RulesyncCheck } from "./rulesync-check.js";

const logger = new ConsoleLogger({ verbose: false, silent: true });

describe("ChecksProcessor.getToolTargets", () => {
  it("should return project-scoped check targets", () => {
    expect(ChecksProcessor.getToolTargets()).toEqual([
      "amp",
      "augmentcode",
      "claudecode",
      "codexcli",
      "cursor",
      "factorydroid",
      "gitlabduo",
      "hermesagent",
      "kilo",
      "kiro-cli",
      "kiro-ide",
      "qwencode",
      "rovodev",
      "takt",
    ]);
  });

  it("should return the global-capable targets for global scope", () => {
    expect(ChecksProcessor.getToolTargets({ global: true })).toEqual(["amp", "goose", "takt"]);
  });

  it("should leave the global-only goose target out of project scope", () => {
    expect(ChecksProcessor.getToolTargets({ global: false })).not.toContain("goose");
  });

  it("should return no simulated targets", () => {
    expect(ChecksProcessor.getToolTargetsSimulated()).toEqual([]);
  });

  it("should expose the amp factory", () => {
    expect(ChecksProcessor.getFactory("amp")).toBeDefined();
    expect(ChecksProcessor.getFactory("cursor")).toBeDefined();
    expect(ChecksProcessor.getFactory("claudecode")).toBeDefined();
    expect(ChecksProcessor.getFactory("copilot")).toBeUndefined();
  });
});

describe("ChecksProcessor constructor", () => {
  it("should throw for an unsupported tool target", () => {
    expect(() => new ChecksProcessor({ toolTarget: "copilot", logger })).toThrow(
      /Invalid tool target for ChecksProcessor/,
    );
  });
});

describe("ChecksProcessor conversion", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  it("should load rulesync checks and convert them to Amp checks", async () => {
    const content = `---
targets: ["*"]
description: "Flags issues"
severity: high
---
Look for issues.
`;
    await writeFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "security.md"),
      content,
    );

    const processor = new ChecksProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "amp",
      logger,
    });

    const rulesyncFiles = await processor.loadRulesyncFiles();
    expect(rulesyncFiles).toHaveLength(1);
    expect(rulesyncFiles[0]).toBeInstanceOf(RulesyncCheck);

    const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
    expect(toolFiles).toHaveLength(1);
    expect(toolFiles[0]).toBeInstanceOf(AmpCheck);
    expect((toolFiles[0] as AmpCheck).getFrontmatter().name).toBe("security");
  });

  it("warns that Amp deprecated checks only when amp checks are emitted", async () => {
    const warn = vi.spyOn(logger, "warn");
    const processor = new ChecksProcessor({
      outputRoot: testDir,
      toolTarget: "amp",
      logger,
    });

    await processor.convertRulesyncFilesToToolFiles([]);
    expect(warn).not.toHaveBeenCalled();

    await processor.convertRulesyncFilesToToolFiles([
      new RulesyncCheck({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        relativeFilePath: "security.md",
        frontmatter: { targets: ["*"], name: "security" },
        body: "Look for issues.",
      }),
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("deprecated project-defined checks"));
  });

  it("should load Amp checks and convert them back to rulesync checks", async () => {
    const content = `---
name: security
description: Flags issues
severity-default: medium
---
Look for issues.
`;
    await writeFileContent(join(testDir, AMP_CHECKS_PROJECT_DIR, "security.md"), content);

    const processor = new ChecksProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "amp",
      logger,
    });

    const toolFiles = await processor.loadToolFiles();
    expect(toolFiles).toHaveLength(1);

    const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);
    expect(rulesyncFiles).toHaveLength(1);
    expect(rulesyncFiles[0]).toBeInstanceOf(RulesyncCheck);
    expect((rulesyncFiles[0] as RulesyncCheck).getFrontmatter().severity).toBe("medium");
  });

  it("should load checks when the output root contains glob metacharacters", async () => {
    const literalRoot = join(testDir, "project(glob)");
    await writeFileContent(
      join(literalRoot, AMP_CHECKS_PROJECT_DIR, "literal.md"),
      "---\nname: literal\ndescription: Literal path\n---\n\nContent",
    );

    const processor = new ChecksProcessor({
      outputRoot: literalRoot,
      inputRoots: [join(literalRoot, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "amp",
      logger,
    });

    const toolFiles = await processor.loadToolFiles({ forDeletion: true });

    expect(toolFiles).toHaveLength(1);
    expect(toolFiles[0]?.getRelativeFilePath()).toBe("literal.md");
  });

  it("should list Takt machine-check definitions in rulesync's namespace for --delete", async () => {
    await writeFileContent(join(testDir, ".takt", "config.yaml"), "provider: claude\n");
    await writeFileContent(join(testDir, ".takt", "checks", "rulesync", "stale.yaml"), "");
    // Someone else's namespace is never rulesync's to sweep.
    await writeFileContent(join(testDir, ".takt", "checks", "project", "mine.yaml"), "");

    const processor = new ChecksProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "takt",
      logger,
    });

    const toolFiles = await processor.loadToolFiles({ forDeletion: true });

    // config.yaml is never deletable, so only the stale definition is listed.
    expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual([
      join("checks", "rulesync", "stale.yaml"),
    ]);
  });

  // `*` is not a legal filename character on Windows.
  it.skipIf(process.platform === "win32")(
    "should not reach a sibling project when the output root ends in a wildcard",
    async () => {
      // Matching too much is the dangerous direction here: every path this
      // returns goes on the `--delete` orphan list, so a root read as a pattern
      // would put another project's files there.
      const literalRoot = join(testDir, "project*x");
      await writeFileContent(
        join(literalRoot, AMP_CHECKS_PROJECT_DIR, "mine.md"),
        "---\nname: mine\ndescription: Mine\n---\n\nContent",
      );
      await writeFileContent(
        join(testDir, "projectOTHERx", AMP_CHECKS_PROJECT_DIR, "theirs.md"),
        "---\nname: theirs\ndescription: Theirs\n---\n\nContent",
      );

      const processor = new ChecksProcessor({
        outputRoot: literalRoot,
        inputRoots: [join(literalRoot, RULESYNC_RELATIVE_DIR_PATH)],
        toolTarget: "amp",
        logger,
      });

      const toolFiles = await processor.loadToolFiles({ forDeletion: true });

      expect(toolFiles.map((file) => file.getRelativeFilePath())).toEqual(["mine.md"]);
    },
  );

  // Windows needs elevated rights to create symlinks, so this one is POSIX-only.
  it.skipIf(process.platform === "win32")(
    "should not load symlinked checks for deletion",
    async () => {
      const sharedDir = join(testDir, "shared");
      const checksDir = join(testDir, AMP_CHECKS_PROJECT_DIR);
      await ensureDir(checksDir);
      await writeFileContent(
        join(sharedDir, "shared.md"),
        "---\nname: shared\ndescription: Shared path\n---\n\nContent",
      );
      await symlink(sharedDir, join(checksDir, "team"));

      const processor = new ChecksProcessor({
        outputRoot: testDir,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        toolTarget: "amp",
        logger,
      });

      expect(await processor.loadToolFiles({ forDeletion: true })).toEqual([]);
    },
  );

  it("should return an empty array when the rulesync checks directory is missing", async () => {
    const processor = new ChecksProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "amp",
      logger,
    });

    expect(await processor.loadRulesyncFiles()).toEqual([]);
  });

  // Windows needs elevated rights to create symlinks, so this one is POSIX-only.
  it.skipIf(process.platform === "win32")(
    "should record a source load failure for a check file that cannot be read",
    async () => {
      await ensureDir(join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH));
      await symlink(
        join(testDir, "gone.md"),
        join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "broken.md"),
      );

      const processor = new ChecksProcessor({
        outputRoot: testDir,
        inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        toolTarget: "amp",
        logger,
      });

      // Unreadable is not unparseable: skipping it would let the orphan sweep
      // delete a check the run merely could not read.
      expect(await processor.loadRulesyncFiles()).toEqual([]);
      expect(processor.hasRulesyncSourceLoadFailure()).toBe(true);
    },
  );

  it("should not record a source load failure for a check file that will not parse", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "notes.md"),
      "just some notes, no frontmatter",
    );

    const processor = new ChecksProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "amp",
      logger,
    });

    expect(await processor.loadRulesyncFiles()).toEqual([]);
    expect(processor.hasRulesyncSourceLoadFailure()).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")(
  "ChecksProcessor orphan sweep of a linked Codex CLI AGENTS.md",
  () => {
    let testDir: string;
    let projectDir: string;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir, cleanup } = await setupTestDirectory());
      projectDir = join(testDir, "project");
      await ensureDir(projectDir);
      vi.spyOn(process, "cwd").mockReturnValue(projectDir);
    });

    afterEach(async () => {
      await cleanup();
      vi.restoreAllMocks();
    });

    const agentsMdWithChecks = `# Outside notes\n\n${renderCodexReviewSection("### Review\n\nCheck it.")}`;

    const sweep = async (dryRun: boolean): Promise<number> => {
      const processor = new ChecksProcessor({
        outputRoot: projectDir,
        toolTarget: "codexcli",
        dryRun,
        logger,
      });
      return processor.removeOrphanAiFiles(
        await processor.loadToolFiles({ forDeletion: true }),
        [],
      );
    };

    it("leaves a file outside the project that AGENTS.md links to as it is", async () => {
      const outsideFile = join(testDir, "outside", "AGENTS.md");
      await writeFileContent(outsideFile, agentsMdWithChecks);
      await symlink(outsideFile, join(projectDir, "AGENTS.md"));

      expect(await sweep(true)).toBe(0);
      expect(await sweep(false)).toBe(0);
      expect(await readFileContent(outsideFile)).toBe(agentsMdWithChecks);
    });

    it("removes the Codex review section from the file an in-project AGENTS.md links to", async () => {
      const linkedFile = join(projectDir, "docs", "AGENTS.md");
      await writeFileContent(linkedFile, agentsMdWithChecks);
      await symlink(join("docs", "AGENTS.md"), join(projectDir, "AGENTS.md"));

      expect(await sweep(true)).toBe(1);
      expect(await readFileContent(linkedFile)).toContain("Check it.");
      expect(await sweep(false)).toBe(1);
      expect(await readFileContent(linkedFile)).not.toContain("Check it.");
      expect(await readFileContent(linkedFile)).toContain("# Outside notes");
    });

    it("still removes the Codex review section from a plain AGENTS.md", async () => {
      const agentsMd = join(projectDir, "AGENTS.md");
      await writeFileContent(agentsMd, agentsMdWithChecks);

      expect(await sweep(false)).toBe(1);
      expect(await readFileContent(agentsMd)).not.toContain("Check it.");
      expect(await readFileContent(agentsMd)).toContain("# Outside notes");
    });
  },
);
