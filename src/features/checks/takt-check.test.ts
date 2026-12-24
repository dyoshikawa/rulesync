import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_CHECKS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { isRecord } from "../../utils/type-guards.js";
import { RulesyncCheck } from "./rulesync-check.js";
import { TaktCheck } from "./takt-check.js";
import { TaktMachineCheckDefinition } from "./takt-machine-check.js";

function rulesyncCheck({
  name,
  body = "",
  frontmatter = {},
}: {
  name: string;
  body?: string;
  frontmatter?: Record<string, unknown>;
}): RulesyncCheck {
  return new RulesyncCheck({
    outputRoot: ".",
    relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
    relativeFilePath: `${name}.md`,
    frontmatter: { targets: ["*"], ...frontmatter },
    body,
  });
}

function workflowOverridesOf(yamlContent: string): Record<string, unknown> {
  const parsed = load(yamlContent);
  if (!isRecord(parsed)) return {};
  return isRecord(parsed.workflow_overrides) ? parsed.workflow_overrides : {};
}

describe("TaktCheck", () => {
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

  async function generate(checks: RulesyncCheck[]): Promise<string> {
    const [toolCheck] = await TaktCheck.fromRulesyncChecks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
      rulesyncChecks: checks,
    });
    if (!toolCheck) throw new Error("expected one config file");
    return toolCheck.getFileContent();
  }

  describe("getSettablePaths", () => {
    it("targets the shared .takt directory", () => {
      expect(TaktCheck.getSettablePaths().relativeDirPath).toBe(".takt");
    });
  });

  it("is never deletable, since config.yaml holds the rest of Takt's settings", () => {
    const check = new TaktCheck({
      outputRoot: testDir,
      relativeDirPath: ".takt",
      relativeFilePath: "config.yaml",
      fileContent: "",
      validate: false,
    });
    expect(check.isDeletable()).toBe(false);
  });

  describe("fromRulesyncChecks", () => {
    it("writes a check body as a string gate", async () => {
      const content = await generate([
        rulesyncCheck({ name: "tests", body: "All tests pass.\n" }),
        rulesyncCheck({ name: "docs", body: "Docs updated." }),
      ]);

      expect(workflowOverridesOf(content).quality_gates).toEqual([
        "All tests pass.",
        "Docs updated.",
      ]);
    });

    it("falls back to the description, then the file stem, for an empty body", async () => {
      const content = await generate([
        rulesyncCheck({ name: "described", frontmatter: { description: "No secrets committed" } }),
        rulesyncCheck({ name: "bare" }),
      ]);

      expect(workflowOverridesOf(content).quality_gates).toEqual(["No secrets committed", "bare"]);
    });

    it("writes a command gate when the takt block names a command", async () => {
      const content = await generate([
        rulesyncCheck({
          name: "quality-check",
          body: "ignored for a command gate",
          frontmatter: {
            takt: { command: "./.takt/quality-gates/check.sh", cwd: ".", timeout_ms: 300000 },
          },
        }),
      ]);

      expect(workflowOverridesOf(content).quality_gates).toEqual([
        {
          type: "command",
          // Named from the file stem, so Takt's logs identify the gate.
          name: "quality-check",
          command: "./.takt/quality-gates/check.sh",
          cwd: ".",
          timeout_ms: 300000,
        },
      ]);
    });

    it("writes run_at, covers and guidance on a before-report command gate", async () => {
      const content = await generate([
        rulesyncCheck({
          name: "unit-tests",
          frontmatter: {
            takt: {
              command: "pnpm test",
              run_at: "before_report",
              covers: ["unit tests pass"],
              guidance: "Fix the failing tests before reporting.",
            },
          },
        }),
      ]);

      expect(workflowOverridesOf(content).quality_gates).toEqual([
        {
          type: "command",
          name: "unit-tests",
          command: "pnpm test",
          run_at: "before_report",
          covers: ["unit tests pass"],
          guidance: "Fix the failing tests before reporting.",
        },
      ]);
    });

    it("warns and drops covers and guidance without run_at: before_report", async () => {
      const logger = createMockLogger();
      const [toolCheck] = await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [
          rulesyncCheck({
            name: "lint",
            frontmatter: {
              takt: { command: "pnpm lint", covers: ["lint passes"], guidance: "Run lint." },
            },
          }),
        ],
        logger,
      });

      expect(workflowOverridesOf(toolCheck?.getFileContent() ?? "").quality_gates).toEqual([
        { type: "command", name: "lint", command: "pnpm lint" },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("without `run_at: before_report`"),
      );
    });

    it("rejects a run_at value Takt does not accept", async () => {
      await expect(
        generate([
          rulesyncCheck({
            name: "bad",
            frontmatter: { takt: { command: "./x.sh", run_at: "after_report" } },
          }),
        ]),
      ).rejects.toThrow(/Invalid `takt` block/);
    });

    it("scopes a gate to the named steps and personas", async () => {
      const content = await generate([
        rulesyncCheck({
          name: "security",
          body: "No security vulnerabilities.",
          frontmatter: { takt: { steps: ["review"], personas: ["coder"] } },
        }),
        rulesyncCheck({ name: "everywhere", body: "Everything builds." }),
      ]);

      const overrides = workflowOverridesOf(content);
      expect(overrides.quality_gates).toEqual(["Everything builds."]);
      expect(overrides.steps).toEqual({
        review: { quality_gates: ["No security vulnerabilities."] },
      });
      expect(overrides.personas).toEqual({
        coder: { quality_gates: ["No security vulnerabilities."] },
      });
    });

    it("turns on quality_gates_edit_only when any check asks for it, and says so", async () => {
      // It narrows where the *other* checks' gates run, so the reach change is
      // not left to be discovered in Takt.
      const logger = createMockLogger();
      const [toolCheck] = await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [
          rulesyncCheck({ name: "a", body: "A." }),
          rulesyncCheck({
            name: "b",
            body: "B.",
            frontmatter: { takt: { quality_gates_edit_only: true } },
          }),
        ],
        logger,
      });

      expect(workflowOverridesOf(toolCheck?.getFileContent() ?? "").quality_gates_edit_only).toBe(
        true,
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("property of the whole quality-gate block"),
      );
    });

    it("stays quiet about edit-only when the scoped gate repeats the unscoped one's text", async () => {
      // Two checks can carry the same directive, so the decision is by position:
      // the scoped one's reach does not change even though its text matches.
      const logger = createMockLogger();
      await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [
          rulesyncCheck({
            name: "scoped",
            body: "A.",
            frontmatter: { takt: { steps: ["review"] } },
          }),
          rulesyncCheck({
            name: "unscoped",
            body: "A.",
            frontmatter: { takt: { quality_gates_edit_only: true } },
          }),
        ],
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("stays quiet about edit-only when every other gate is scoped", async () => {
      // Takt applies the flag to the unscoped gates only, so a scoped gate's
      // reach does not change and there is nothing to report.
      const logger = createMockLogger();
      await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [
          rulesyncCheck({
            name: "scoped",
            body: "A.",
            frontmatter: { takt: { steps: ["review"] } },
          }),
          rulesyncCheck({
            name: "b",
            body: "B.",
            frontmatter: { takt: { quality_gates_edit_only: true } },
          }),
        ],
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("warns and falls back to a string gate for a takt block that is not a mapping", async () => {
      const logger = createMockLogger();
      const [toolCheck] = await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [
          rulesyncCheck({ name: "odd", body: "Gate.", frontmatter: { takt: "command: ./x.sh" } }),
        ],
        logger,
      });

      expect(workflowOverridesOf(toolCheck?.getFileContent() ?? "").quality_gates).toEqual([
        "Gate.",
      ]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("expected a mapping"));
    });

    it("rejects a takt block Takt itself would refuse", async () => {
      await expect(
        generate([rulesyncCheck({ name: "bad", frontmatter: { takt: { command: "" } } })]),
      ).rejects.toThrow(/Invalid `takt` block/);
    });

    it("preserves every other key of config.yaml and replaces the owned block", async () => {
      const dirPath = join(testDir, ".takt");
      await ensureDir(dirPath);
      await writeFileContent(
        join(dirPath, "config.yaml"),
        [
          "provider: claude",
          "workflow_mcp_servers:",
          "  stdio: true",
          "workflow_overrides:",
          "  quality_gates:",
          '    - "A gate a previous generate wrote"',
          "",
        ].join("\n"),
      );

      const content = await generate([rulesyncCheck({ name: "only", body: "The only gate." })]);
      const parsed = load(content);
      if (!isRecord(parsed)) throw new Error("expected object");

      expect(parsed.provider).toBe("claude");
      expect(parsed.workflow_mcp_servers).toEqual({ stdio: true });
      // Owned block: the stale gate is gone rather than merged with the new one.
      expect(workflowOverridesOf(content).quality_gates).toEqual(["The only gate."]);
    });

    it("retracts a block a previous generate wrote when every remaining check names another tool", async () => {
      // Ownership: the gates were derived from `.rulesync/checks/`, so once no
      // check there targets Takt they are rulesync's to remove. (Emptying the
      // directory entirely is a different path — the feature never runs, so the
      // gates stay; `docs/reference/file-formats.md` says so.)
      const dirPath = join(testDir, ".takt");
      await ensureDir(dirPath);
      await writeFileContent(
        join(dirPath, "config.yaml"),
        [
          "provider: claude",
          "workflow_overrides:",
          "  quality_gates:",
          "    - type: command",
          '      command: "./scripts/audit.sh"',
          "",
        ].join("\n"),
      );
      const logger = createMockLogger();

      const [toolCheck] = await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [],
        logger,
      });

      const parsed = load(toolCheck?.getFileContent() ?? "");
      if (!isRecord(parsed)) throw new Error("expected object");
      expect(parsed.workflow_overrides).toBeUndefined();
      expect(parsed.provider).toBe("claude");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no check targets Takt"));
    });

    it("groups a step named __proto__ without crashing", async () => {
      const content = await generate([
        rulesyncCheck({
          name: "odd",
          body: "Gate.",
          frontmatter: { takt: { steps: ["__proto__"] } },
        }),
      ]);

      // The key itself is dropped on the way into the document, but the run
      // completes rather than throwing on `Object.prototype`.
      expect(workflowOverridesOf(content).steps).toEqual({});
    });

    it("leaves config.yaml alone when no check targets Takt", async () => {
      // Checks exist but name other tools, so this run has nothing to say about
      // Takt's gates: writing an empty block would create a config.yaml for a
      // project that has none, and wipe gates the user wrote by hand.
      const toolChecks = await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [],
      });

      // No config.yaml on disk, so there is nothing of ours to retract either.
      expect(toolChecks).toEqual([]);
    });
  });

  describe("toRulesyncChecks", () => {
    function imported(yamlContent: string): RulesyncCheck[] {
      return new TaktCheck({
        outputRoot: testDir,
        relativeDirPath: ".takt",
        relativeFilePath: "config.yaml",
        fileContent: yamlContent,
      }).toRulesyncChecks();
    }

    it("splits the block into one check per gate", async () => {
      const checks = imported(
        [
          "workflow_overrides:",
          "  quality_gates:",
          '    - "All tests pass"',
          "    - type: command",
          "      name: quality-check",
          '      command: "./check.sh"',
          "  steps:",
          "    review:",
          "      quality_gates:",
          '        - "No security vulnerabilities"',
          "",
        ].join("\n"),
      );

      expect(checks.map((check) => check.getRelativeFilePath())).toEqual([
        "all-tests-pass-1.md",
        "quality-check-2.md",
        "review-no-security-vulnerabilities-3.md",
      ]);
      expect(checks[0]?.getBody()).toBe("All tests pass");
      // Prose applies anywhere, so it imports like an Amp check; the command
      // gate stays Takt-only because its body is empty.
      expect(checks[0]?.getFrontmatter().targets).toEqual(["*"]);
      expect(checks[1]?.getFrontmatter().targets).toEqual(["takt"]);
      expect(checks[1]?.getFrontmatter().takt).toEqual({
        name: "quality-check",
        command: "./check.sh",
      });
      expect(checks[2]?.getFrontmatter().takt).toEqual({ steps: ["review"] });
    });

    it("returns nothing for a config with no overrides block", () => {
      expect(imported("provider: claude\n")).toEqual([]);
    });

    it("skips a gate whose shape Takt would not accept", () => {
      const checks = imported(
        ["workflow_overrides:", "  quality_gates:", "    - type: unknown", "      x: 1", ""].join(
          "\n",
        ),
      );

      expect(checks).toEqual([]);
    });

    it("restores quality_gates_edit_only onto every imported check", async () => {
      // Block-level upstream, and generate turns it on when any check asks for
      // it, so putting it back on each check round-trips the block.
      const checks = imported(
        [
          "workflow_overrides:",
          "  quality_gates_edit_only: true",
          "  quality_gates:",
          '    - "All tests pass"',
          "",
        ].join("\n"),
      );

      expect(checks[0]?.getFrontmatter().takt).toEqual({ quality_gates_edit_only: true });
    });

    it("applies the slug rules to a scope name from someone else's config", () => {
      // A raw `feature/review` would write a nested file the flat loader never
      // reads back.
      const checks = imported(
        [
          "workflow_overrides:",
          "  steps:",
          '    "feature/review":',
          "      quality_gates:",
          '        - "Gate"',
          "",
        ].join("\n"),
      );

      expect(checks[0]?.getRelativeFilePath()).toBe("feature-review-gate-1.md");
    });

    it("skips a command gate carrying a field of the wrong type", () => {
      // Importing it would write a check the next generate refuses to convert.
      const checks = imported(
        [
          "workflow_overrides:",
          "  quality_gates:",
          "    - type: command",
          '      command: "./check.sh"',
          "      cwd: 3",
          "",
        ].join("\n"),
      );

      expect(checks).toEqual([]);
    });

    it("keeps run_at, covers and guidance of a hand-written before-report gate", () => {
      const checks = imported(
        [
          "workflow_overrides:",
          "  quality_gates:",
          "    - type: command",
          "      name: tests",
          '      command: "pnpm test"',
          "      run_at: before_report",
          "      covers:",
          "        - unit tests pass",
          "      guidance: Fix the failing tests.",
          "",
        ].join("\n"),
      );

      expect(checks[0]?.getFrontmatter().takt).toEqual({
        name: "tests",
        command: "pnpm test",
        run_at: "before_report",
        covers: ["unit tests pass"],
        guidance: "Fix the failing tests.",
      });
    });

    it("skips a command gate with covers but no run_at, which Takt refuses to load", () => {
      const checks = imported(
        [
          "workflow_overrides:",
          "  quality_gates:",
          "    - type: command",
          '      command: "pnpm test"',
          "      covers:",
          "        - unit tests pass",
          "",
        ].join("\n"),
      );

      expect(checks).toEqual([]);
    });

    it("round-trips a before-report gate through generate and import twice", async () => {
      const source = rulesyncCheck({
        name: "gate",
        frontmatter: {
          targets: ["takt"],
          takt: {
            command: "./check.sh",
            run_at: "before_report",
            covers: ["build passes"],
            guidance: "Rebuild.",
          },
        },
      });
      const first = await generate([source]);
      const reimported = imported(first);
      const second = await generate(reimported);

      expect(second).toBe(first);
      expect(imported(second)[0]?.getFrontmatter().takt).toEqual({
        name: "gate",
        command: "./check.sh",
        run_at: "before_report",
        covers: ["build passes"],
        guidance: "Rebuild.",
      });
    });

    it("round-trips a generated block back to the same gates", async () => {
      const content = await generate([
        rulesyncCheck({ name: "tests", body: "All tests pass." }),
        rulesyncCheck({
          name: "gate",
          frontmatter: { takt: { command: "./check.sh", steps: ["review"] } },
        }),
      ]);

      const checks = imported(content);
      expect(checks[0]?.getBody()).toBe("All tests pass.");
      expect(checks[1]?.getFrontmatter().takt).toEqual({
        name: "gate",
        command: "./check.sh",
        steps: ["review"],
      });
    });
  });

  describe("machine checks", () => {
    async function generateAll(
      checks: RulesyncCheck[],
      {
        global = false,
        logger,
      }: { global?: boolean; logger?: ReturnType<typeof createMockLogger> } = {},
    ): Promise<{ config: string; definitions: Record<string, unknown> }> {
      const [config, ...rest] = await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: checks,
        global,
        logger,
      });
      if (!config) throw new Error("expected the config file");
      const definitions: Record<string, unknown> = {};
      for (const file of rest) {
        expect(file).toBeInstanceOf(TaktMachineCheckDefinition);
        definitions[file.getRelativeFilePath().replaceAll("\\", "/")] = load(file.getFileContent());
      }
      return { config: config.getFileContent(), definitions };
    }

    async function writeAll(checks: RulesyncCheck[]): Promise<void> {
      const files = await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: checks,
      });
      for (const file of files) {
        await writeFileContent(file.getFilePath(), file.getFileContent());
      }
    }

    it("writes a definition under the rulesync namespace and binds it by ID", async () => {
      const { config, definitions } = await generateAll([
        rulesyncCheck({
          name: "Lint",
          frontmatter: {
            takt: {
              machine_check: true,
              command: "./scripts/lint.sh",
              cwd: ".",
              timeout_ms: 300000,
              max_attempts: 2,
              on_exhausted: "continue",
              applicability: { changed_files: { any: ["**/*.ts"] }, tools: { all: ["node"] } },
            },
          },
        }),
      ]);

      expect(workflowOverridesOf(config)).toEqual({ machine_checks: [{ uses: "rulesync/lint" }] });
      expect(definitions).toEqual({
        "checks/rulesync/lint.yaml": {
          name: "rulesync/lint",
          executor: { type: "command", command: "./scripts/lint.sh", cwd: ".", timeout_ms: 300000 },
          applicability: { changed_files: { any: ["**/*.ts"] }, tools: { all: ["node"] } },
          defaults: { scope: "task_diff", max_attempts: 2, on_exhausted: "continue" },
        },
      });
    });

    it("uses the rulesync-global namespace in global mode, so the scopes never share an ID", async () => {
      const { config, definitions } = await generateAll(
        [
          rulesyncCheck({
            name: "lint",
            frontmatter: { takt: { machine_check: true, command: "lint" } },
          }),
        ],
        { global: true },
      );

      expect(workflowOverridesOf(config)).toEqual({
        machine_checks: [{ uses: "rulesync-global/lint" }],
      });
      expect(Object.keys(definitions)).toEqual(["checks/rulesync-global/lint.yaml"]);
      expect(definitions["checks/rulesync-global/lint.yaml"]).toMatchObject({
        name: "rulesync-global/lint",
        applicability: {},
      });
    });

    it("derives the enforcement from severity unless the takt block states one", async () => {
      const logger = createMockLogger();
      const { definitions } = await generateAll(
        [
          rulesyncCheck({
            name: "low",
            frontmatter: {
              severity: "low",
              takt: { machine_check: true, command: "a", max_attempts: 2 },
            },
          }),
          rulesyncCheck({
            name: "critical",
            frontmatter: { severity: "critical", takt: { machine_check: true, command: "b" } },
          }),
          rulesyncCheck({
            name: "explicit",
            frontmatter: {
              severity: "low",
              takt: { machine_check: true, command: "c", enforcement: "required" },
            },
          }),
          rulesyncCheck({
            name: "unset",
            frontmatter: { takt: { machine_check: true, command: "d" } },
          }),
        ],
        { logger },
      );

      const defaultsOf = (name: string): unknown =>
        (definitions[`checks/rulesync/${name}.yaml`] as { defaults: unknown }).defaults;
      // Advisory checks never retry, and Takt refuses max_attempts on one.
      expect(defaultsOf("low")).toEqual({ scope: "task_diff", enforcement: "advisory" });
      expect(defaultsOf("critical")).toEqual({ scope: "task_diff", enforcement: "required" });
      expect(defaultsOf("explicit")).toEqual({ scope: "task_diff", enforcement: "required" });
      expect(defaultsOf("unset")).toEqual({ scope: "task_diff" });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("advisory machine check"));
    });

    it("binds a step-scoped machine check under its steps, beside that step's gates", async () => {
      const { config } = await generateAll([
        rulesyncCheck({
          name: "lint",
          frontmatter: {
            takt: { machine_check: true, command: "lint", steps: ["implement", "implement"] },
          },
        }),
        rulesyncCheck({
          name: "gate",
          body: "No TODOs.",
          frontmatter: { takt: { steps: ["implement"] } },
        }),
      ]);

      expect(workflowOverridesOf(config)).toEqual({
        steps: {
          implement: {
            quality_gates: ["No TODOs."],
            machine_checks: [{ uses: "rulesync/lint" }],
          },
        },
      });
    });

    it("turns on machine_checks_edit_only when any machine check asks for it", async () => {
      const { config } = await generateAll([
        rulesyncCheck({
          name: "lint",
          frontmatter: {
            takt: { machine_check: true, command: "lint", machine_checks_edit_only: true },
          },
        }),
      ]);

      expect(workflowOverridesOf(config)).toEqual({
        machine_checks: [{ uses: "rulesync/lint" }],
        machine_checks_edit_only: true,
      });
    });

    it("falls back to a command gate for a persona-scoped machine check, which Takt has no axis for", async () => {
      const logger = createMockLogger();
      const { config, definitions } = await generateAll(
        [
          rulesyncCheck({
            name: "lint",
            frontmatter: { takt: { machine_check: true, command: "lint", personas: ["coder"] } },
          }),
        ],
        { logger },
      );

      expect(definitions).toEqual({});
      expect(workflowOverridesOf(config)).toEqual({
        personas: {
          coder: { quality_gates: [{ type: "command", name: "lint", command: "lint" }] },
        },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("persona-level"));
    });

    it("falls back to a string gate for machine_check without a command", async () => {
      const logger = createMockLogger();
      const { config, definitions } = await generateAll(
        [
          rulesyncCheck({
            name: "lint",
            body: "Lint passes.",
            frontmatter: { takt: { machine_check: true } },
          }),
        ],
        { logger },
      );

      expect(definitions).toEqual({});
      expect(workflowOverridesOf(config)).toEqual({ quality_gates: ["Lint passes."] });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("without a `command`"));
    });

    it("warns about machine-check keys on a gate and gate keys on a machine check", async () => {
      const logger = createMockLogger();
      const { config, definitions } = await generateAll(
        [
          rulesyncCheck({
            name: "gate",
            frontmatter: { takt: { command: "a", enforcement: "advisory" } },
          }),
          rulesyncCheck({
            name: "machine",
            frontmatter: {
              takt: {
                machine_check: true,
                command: "b",
                run_at: "before_report",
                guidance: "Fix it.",
              },
            },
          }),
        ],
        { logger },
      );

      expect(workflowOverridesOf(config)).toEqual({
        quality_gates: [{ type: "command", name: "gate", command: "a" }],
        machine_checks: [{ uses: "rulesync/machine" }],
      });
      expect(definitions["checks/rulesync/machine.yaml"]).toMatchObject({
        executor: { type: "command", command: "b" },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`enforcement` without"));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("`run_at`, `guidance` on a machine check"),
      );
    });

    it("warns that the body of a machine check is not written", async () => {
      const logger = createMockLogger();
      const takt = { machine_check: true, command: "./lint.sh" };
      const { definitions } = await generateAll(
        [
          rulesyncCheck({
            name: "lint",
            body: "Fix every error.",
            frontmatter: { targets: ["takt"], takt },
          }),
          rulesyncCheck({ name: "types", body: "\n", frontmatter: { targets: ["takt"], takt } }),
          // The other tools need this body, so it is only noted.
          rulesyncCheck({ name: "shared", body: "For all.", frontmatter: { takt } }),
        ],
        { logger },
      );

      expect(JSON.stringify(definitions)).not.toContain("Fix every error.");
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/lint\.md is a machine check.*body, so it is not written/),
      );
      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringMatching(/shared\.md is a machine check.*body, so it is not written/),
      );
    });

    it("keeps two checks that slugify the same on separate IDs", async () => {
      const { definitions } = await generateAll([
        rulesyncCheck({
          name: "lint",
          frontmatter: { takt: { machine_check: true, command: "a" } },
        }),
        rulesyncCheck({
          name: "other",
          frontmatter: { takt: { machine_check: true, command: "b", name: "Lint" } },
        }),
      ]);

      expect(Object.keys(definitions)).toEqual([
        "checks/rulesync/lint.yaml",
        "checks/rulesync/lint-2.yaml",
      ]);
    });

    it("rejects an applicability glob Takt would refuse", async () => {
      await expect(
        generateAll([
          rulesyncCheck({
            name: "lint",
            frontmatter: {
              takt: {
                machine_check: true,
                command: "lint",
                applicability: { changed_files: { any: ["../outside/**"] } },
              },
            },
          }),
        ]),
      ).rejects.toThrow("repository-relative");
    });

    it.each(["{src,..}/x.ts", "src/{a,../b}/*.ts", "{a,{b,..}}/x", "{src,/abs}/x"])(
      "rejects %s, whose brace alternatives Takt would refuse",
      async (glob) => {
        await expect(
          generateAll([
            rulesyncCheck({
              name: "lint",
              frontmatter: {
                takt: {
                  machine_check: true,
                  command: "lint",
                  applicability: { changed_files: { any: [glob] } },
                },
              },
            }),
          ]),
        ).rejects.toThrow("repository-relative");
      },
    );

    it("accepts brace alternatives and ranges that stay inside the repository", async () => {
      const { definitions } = await generateAll([
        rulesyncCheck({
          name: "lint",
          frontmatter: {
            takt: {
              machine_check: true,
              command: "lint",
              applicability: { changed_files: { any: ["{src,lib}/**/*.{ts,tsx}", "v{1..3}/x"] } },
            },
          },
        }),
      ]);
      expect(definitions["checks/rulesync/lint.yaml"]).toMatchObject({
        applicability: { changed_files: { any: ["{src,lib}/**/*.{ts,tsx}", "v{1..3}/x"] } },
      });
    });

    it("rejects a timeout_ms past Takt's Node.js timer limit", async () => {
      await expect(
        generateAll([
          rulesyncCheck({
            name: "lint",
            frontmatter: {
              takt: { machine_check: true, command: "lint", timeout_ms: 2_147_483_648 },
            },
          }),
        ]),
      ).rejects.toThrow("Invalid `takt` block");
      await expect(
        generateAll([
          rulesyncCheck({
            name: "gate",
            frontmatter: { takt: { command: "x", timeout_ms: 2_147_483_648 } },
          }),
        ]),
      ).rejects.toThrow("Invalid `takt` block");
    });

    it("warns when the user's kept machine_checks_edit_only also narrows rulesync's unscoped checks", async () => {
      await ensureDir(join(testDir, ".takt"));
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "workflow_overrides:",
          "  machine_checks:",
          "    - uses: project/lint",
          "  machine_checks_edit_only: true",
          "",
        ].join("\n"),
      );
      const logger = createMockLogger();

      const { config } = await generateAll(
        [
          rulesyncCheck({
            name: "lint",
            frontmatter: { takt: { machine_check: true, command: "lint" } },
          }),
        ],
        { logger },
      );

      expect(workflowOverridesOf(config).machine_checks_edit_only).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("sets `machine_checks_edit_only: true` for its own"),
      );
    });

    it("stays quiet about the kept machine_checks_edit_only when rulesync's checks are all step-scoped", async () => {
      await ensureDir(join(testDir, ".takt"));
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        "workflow_overrides:\n  machine_checks:\n    - uses: project/lint\n  machine_checks_edit_only: true\n",
      );
      const logger = createMockLogger();

      await generateAll(
        [
          rulesyncCheck({
            name: "lint",
            frontmatter: { takt: { machine_check: true, command: "lint", steps: ["implement"] } },
          }),
        ],
        { logger },
      );

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("carries over bindings to definitions outside rulesync's namespace", async () => {
      await ensureDir(join(testDir, ".takt"));
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "workflow_overrides:",
          "  machine_checks:",
          "    - uses: ai-antipattern/redundant-optional-call",
          "      enforcement: required",
          "    - uses: rulesync/stale",
          "  machine_checks_edit_only: true",
          "  steps:",
          "    implement:",
          "      machine_checks:",
          "        - uses: project/existing-script",
          "      quality_gates:",
          '        - "Old gate"',
          "",
        ].join("\n"),
      );

      const { config } = await generateAll([
        rulesyncCheck({
          name: "lint",
          frontmatter: { takt: { machine_check: true, command: "lint" } },
        }),
      ]);

      expect(workflowOverridesOf(config)).toEqual({
        machine_checks: [
          { uses: "ai-antipattern/redundant-optional-call", enforcement: "required" },
          { uses: "rulesync/lint" },
        ],
        machine_checks_edit_only: true,
        steps: { implement: { machine_checks: [{ uses: "project/existing-script" }] } },
      });
    });

    it("keeps foreign bindings when it retracts the block because no check targets Takt", async () => {
      await ensureDir(join(testDir, ".takt"));
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "workflow_overrides:",
          "  quality_gates:",
          '    - "Old gate"',
          "  machine_checks:",
          "    - uses: rulesync/lint",
          "    - uses: project/lint",
          "",
        ].join("\n"),
      );

      const [config] = await TaktCheck.fromRulesyncChecks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
        rulesyncChecks: [],
      });

      expect(workflowOverridesOf(config?.getFileContent() ?? "")).toEqual({
        machine_checks: [{ uses: "project/lint" }],
      });
    });

    it("round-trips machine checks through generate, import and generate", async () => {
      const source = [
        rulesyncCheck({
          name: "lint",
          frontmatter: {
            severity: "high",
            takt: {
              machine_check: true,
              command: "./lint.sh",
              timeout_ms: 1000,
              quint_replay: true,
              max_attempts: 2,
              applicability: { project_files: { any: ["package.json"] } },
              steps: ["implement", "fix"],
            },
          },
        }),
        rulesyncCheck({ name: "tests", body: "All tests pass." }),
      ];
      await writeAll(source);

      const loaded = await TaktCheck.fromFile({
        outputRoot: testDir,
        relativeFilePath: "config.yaml",
      });
      const imported = loaded.toRulesyncChecks();
      expect(imported.map((check) => check.getRelativeFilePath())).toEqual([
        "all-tests-pass-1.md",
        "lint.md",
      ]);
      expect(imported[1]?.getFrontmatter()).toEqual({
        targets: ["takt"],
        takt: {
          machine_check: true,
          command: "./lint.sh",
          timeout_ms: 1000,
          quint_replay: true,
          applicability: { project_files: { any: ["package.json"] } },
          enforcement: "required",
          max_attempts: 2,
          steps: ["fix", "implement"],
        },
      });

      const first = await generateAll(source);
      expect(first.definitions["checks/rulesync/lint.yaml"]).toMatchObject({
        executor: { quint_replay: true },
      });
      const second = await generateAll(imported);
      expect(second.definitions).toEqual(first.definitions);
      expect(workflowOverridesOf(second.config)).toEqual(workflowOverridesOf(first.config));
    });

    it("keeps the first binding's settings and warns when bindings of one check disagree", async () => {
      await writeAll([
        rulesyncCheck({
          name: "lint",
          frontmatter: { takt: { machine_check: true, command: "a" } },
        }),
      ]);
      await writeFileContent(
        join(testDir, ".takt", "config.yaml"),
        [
          "workflow_overrides:",
          "  machine_checks:",
          "    - uses: rulesync/lint",
          "      max_attempts: 2",
          "  steps:",
          "    implement:",
          "      machine_checks:",
          "        - uses: rulesync/lint",
          "          max_attempts: 5",
          "",
        ].join("\n"),
      );
      const logger = createMockLogger();

      const loaded = await TaktCheck.fromFile({
        outputRoot: testDir,
        relativeFilePath: "config.yaml",
      });
      const [check] = loaded.toRulesyncChecks({ logger });

      expect(check?.getFrontmatter().takt).toMatchObject({ max_attempts: 2 });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "keeps the first binding's (max_attempts: 2) and drops step \"implement\"'s (max_attempts: 5)",
        ),
      );
    });

    it("leaves a binding in config.yaml when its definition is missing or renamed", async () => {
      await writeAll([
        rulesyncCheck({
          name: "lint",
          frontmatter: { takt: { machine_check: true, command: "a" } },
        }),
        rulesyncCheck({
          name: "gone",
          frontmatter: { takt: { machine_check: true, command: "b" } },
        }),
      ]);
      await writeFileContent(
        join(testDir, ".takt", "checks", "rulesync", "lint.yaml"),
        "name: rulesync/other\nexecutor: {type: command, command: a}\napplicability: {}\ndefaults: {scope: task_diff}\n",
      );
      await writeFileContent(join(testDir, ".takt", "checks", "rulesync", "gone.yaml"), "");

      const loaded = await TaktCheck.fromFile({
        outputRoot: testDir,
        relativeFilePath: "config.yaml",
      });
      expect(loaded.toRulesyncChecks()).toEqual([]);
    });

    it("loads an owned definition path as a deletable definition of its own scope only", async () => {
      const project = TaktCheck.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".takt",
        relativeFilePath: join("checks", "rulesync", "lint.yaml"),
      });
      const otherScope = TaktCheck.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".takt",
        relativeFilePath: join("checks", "rulesync-global", "lint.yaml"),
      });

      expect(project).toBeInstanceOf(TaktMachineCheckDefinition);
      expect(project.isDeletable()).toBe(true);
      expect(otherScope.isDeletable()).toBe(false);
      expect(project.toRulesyncChecks()).toEqual([]);
      expect(
        TaktCheck.forDeletion({
          relativeDirPath: ".takt",
          relativeFilePath: "config.yaml",
        }).isDeletable(),
      ).toBe(false);
    });
  });
});
