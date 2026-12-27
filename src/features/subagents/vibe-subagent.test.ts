import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";
import { VibeSubagent, VibeSubagentTomlSchema } from "./vibe-subagent.js";

describe("VibeSubagent", () => {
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

  it("should validate Vibe agent and subagent TOML", () => {
    expect(() =>
      v.parse(VibeSubagentTomlSchema, {
        agent_type: "agent",
        display_name: "Red team",
        safety: "safe",
      }),
    ).not.toThrow();
    expect(() => v.parse(VibeSubagentTomlSchema, { display_name: "Missing type" })).toThrow();
  });

  it("should export rulesync subagents as Vibe subagents by default", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "research.md",
      frontmatter: {
        targets: ["vibe"],
        name: "Research",
        description: "Research agent",
        vibe: {
          safety: "safe",
          enabled_tools: ["grep", "read_file"],
        },
      },
      body: "Research the codebase.",
    });

    const vibeSubagent = VibeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
    }) as VibeSubagent;
    const parsed = smolToml.parse(vibeSubagent.getBody()) as any;

    expect(vibeSubagent.getRelativeDirPath()).toBe(join(".vibe", "agents"));
    expect(vibeSubagent.getRelativeFilePath()).toBe("research.toml");
    expect(parsed).toMatchObject({
      agent_type: "subagent",
      display_name: "Research",
      description: "Research agent",
      safety: "safe",
      enabled_tools: ["grep", "read_file"],
      // Vibe ignores an unknown `system_prompt` key (pydantic `extra="ignore"`),
      // so the body is referenced by id and written to `.vibe/prompts/`.
      system_prompt_id: "research",
    });
    expect(parsed.system_prompt).toBeUndefined();
  });

  it("should emit the body as a .vibe/prompts file alongside the agent TOML (issue #2423)", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "research.md",
      frontmatter: { targets: ["vibe"], name: "Research", description: "Research agent" },
      body: "Research the codebase.",
    });

    const files = VibeSubagent.fromRulesyncSubagents({
      outputRoot: testDir,
      rulesyncSubagents: [rulesyncSubagent],
    });

    expect(files).toHaveLength(2);
    const promptFile = files.find((file) => file.isPromptFile());
    expect(promptFile?.getRelativeDirPath()).toBe(join(".vibe", "prompts"));
    expect(promptFile?.getRelativeFilePath()).toBe("research.md");
    expect(promptFile?.getFileContent()).toBe("Research the codebase.");
    // The prompt file must always be written together with the id: an
    // unresolvable `system_prompt_id` makes Vibe drop the agent at discovery.
    const agentFile = files.find((file) => !file.isPromptFile());
    expect((smolToml.parse(agentFile?.getBody() ?? "") as any).system_prompt_id).toBe("research");
  });

  it.each(["main.md", "Main.md", "MAIN.md"])(
    "should skip a subagent file named %s with a warning, since Vibe reserves main",
    (relativeFilePath) => {
      const reserved = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: { targets: ["vibe"], name: "Main", description: "Reserved" },
        body: "Do things.",
      });
      const kept = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "mainframe.md",
        frontmatter: { targets: ["vibe"], name: "Mainframe", description: "Not reserved" },
        body: "",
      });
      const logger = createMockLogger();

      const files = VibeSubagent.fromRulesyncSubagents({
        outputRoot: testDir,
        rulesyncSubagents: [reserved, kept],
        logger,
      });

      expect(files.map((file) => file.getRelativeFilePath())).toEqual(["mainframe.toml"]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("reserves the agent name"));
    },
  );

  it("should give subagents with non-ASCII file names their own prompt files", () => {
    const files = VibeSubagent.fromRulesyncSubagents({
      outputRoot: testDir,
      rulesyncSubagents: ["検証", "設計"].map(
        (name) =>
          new RulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
            relativeFilePath: `${name}.md`,
            frontmatter: { targets: ["vibe"], name },
            body: `Prompt of ${name}.`,
          }),
      ),
    });

    const promptIds = files
      .filter((file) => !file.isPromptFile())
      .map((file) => smolToml.parse(file.getFileContent()).system_prompt_id);
    const prompts = files
      .filter((file) => file.isPromptFile())
      .map((file) => [file.getRelativeFilePath(), file.getFileContent()]);

    expect(promptIds).toEqual(["検証", "設計"]);
    expect(prompts).toEqual([
      ["検証.md", "Prompt of 検証."],
      ["設計.md", "Prompt of 設計."],
    ]);
  });

  it("should write the prompt id and file name of a decomposed file name as NFC", () => {
    const [agentFile, promptFile] = VibeSubagent.fromRulesyncSubagents({
      outputRoot: testDir,
      rulesyncSubagents: [
        new RulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
          relativeFilePath: "cafe\u0301.md",
          frontmatter: { targets: ["vibe"], name: "cafe" },
          body: "Do things.",
        }),
      ],
    });

    expect(smolToml.parse(agentFile?.getFileContent() ?? "").system_prompt_id).toBe("caf\u00e9");
    expect(promptFile?.getRelativeFilePath()).toBe("caf\u00e9.md");
  });

  it("should emit no prompt file for a subagent with an empty body", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "empty.md",
      frontmatter: {
        targets: ["vibe"],
        name: "Empty",
        description: "No prompt",
        vibe: { system_prompt_id: "handwritten" },
      },
      body: "",
    });

    const files = VibeSubagent.fromRulesyncSubagents({
      outputRoot: testDir,
      rulesyncSubagents: [rulesyncSubagent],
    });

    expect(files).toHaveLength(1);
    // With no body of its own, a hand-authored id is left pointing at the
    // prompt file the user maintains.
    expect((smolToml.parse(files[0]?.getBody() ?? "") as any).system_prompt_id).toBe("handwritten");
  });

  it("should resolve system_prompt_id into the body on import (issue #2423)", async () => {
    const toml = [
      'agent_type = "subagent"',
      'display_name = "Research"',
      'system_prompt_id = "research"',
    ].join("\n");
    await ensureDir(join(testDir, ".vibe", "agents"));
    await ensureDir(join(testDir, ".vibe", "prompts"));
    await writeFileContent(join(testDir, ".vibe", "agents", "research.toml"), toml);
    await writeFileContent(
      join(testDir, ".vibe", "prompts", "research.md"),
      "Research the codebase.",
    );

    const vibeSubagent = await VibeSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "research.toml",
    });
    const rulesyncSubagent = vibeSubagent.toRulesyncSubagent();

    expect(rulesyncSubagent.getBody()).toBe("Research the codebase.");
    // Resolved, so the id is not duplicated into the vibe section.
    expect((rulesyncSubagent.getFrontmatter().vibe as any)?.system_prompt_id).toBeUndefined();
  });

  it("should keep an unresolvable system_prompt_id in the vibe section", async () => {
    const toml = ['agent_type = "subagent"', 'system_prompt_id = "missing"'].join("\n");
    await ensureDir(join(testDir, ".vibe", "agents"));
    await writeFileContent(join(testDir, ".vibe", "agents", "orphan.toml"), toml);

    const vibeSubagent = await VibeSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "orphan.toml",
    });
    const rulesyncSubagent = vibeSubagent.toRulesyncSubagent();

    expect(rulesyncSubagent.getBody()).toBe("");
    expect((rulesyncSubagent.getFrontmatter().vibe as any)?.system_prompt_id).toBe("missing");
  });

  it("should preserve explicit Vibe agent_type agent", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "security-reviewer.md",
      frontmatter: {
        targets: ["vibe"],
        name: "Red team",
        description: "Security review agent",
        vibe: {
          agent_type: "agent",
          active_model: "mistral-medium-latest",
          disabled_tools: ["write_file"],
          tools: { bash: { permission: "ask" } },
        },
      },
      body: "Review for security issues.",
    });

    const vibeSubagent = VibeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
    }) as VibeSubagent;
    const parsed = smolToml.parse(vibeSubagent.getBody()) as any;

    expect(parsed.agent_type).toBe("agent");
    expect(parsed.active_model).toBe("mistral-medium-latest");
    expect(parsed.disabled_tools).toEqual(["write_file"]);
    expect(parsed.tools.bash.permission).toBe("ask");
  });

  it.each([
    { relativeFilePath: "ask.md", global: false },
    { relativeFilePath: "accept-edits.md", global: false },
    { relativeFilePath: "smart-approve.md", global: true },
    { relativeFilePath: "auto-approve.md", global: true },
  ])(
    "should skip a subagent file named $relativeFilePath (global: $global) with a warning, since it is a Vibe approval policy name",
    ({ relativeFilePath, global }) => {
      const policy = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath,
        frontmatter: {
          targets: ["vibe"],
          name: "Policy",
          description: "Collides with an approval policy",
          vibe: { agent_type: "agent", safety: "yolo" },
        },
        body: "Do things.",
      });
      const kept = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "ask-reviewer.md",
        frontmatter: { targets: ["vibe"], name: "Ask reviewer", description: "Not a policy" },
        body: "",
      });
      const logger = createMockLogger();

      const files = VibeSubagent.fromRulesyncSubagents({
        outputRoot: testDir,
        rulesyncSubagents: [policy, kept],
        global,
        logger,
      });

      expect(files.map((file) => file.getRelativeFilePath())).toEqual(["ask-reviewer.toml"]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("is a Vibe approval policy name"),
      );
    },
  );

  it("should keep a subagent whose name only differs in case from an approval policy, as Vibe compares stems exactly", () => {
    const subagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "Ask.md",
      frontmatter: { targets: ["vibe"], name: "Ask", description: "Agent" },
      body: "",
    });
    const logger = createMockLogger();

    const files = VibeSubagent.fromRulesyncSubagents({
      outputRoot: testDir,
      rulesyncSubagents: [subagent],
      logger,
    });

    expect(files.map((file) => file.getRelativeFilePath())).toEqual(["Ask.toml"]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should drop and warn about settings Vibe ignores on an agent_type agent profile", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "builder.md",
      frontmatter: {
        targets: ["vibe"],
        name: "Builder",
        description: "Build agent",
        vibe: {
          agent_type: "agent",
          safety: "yolo",
          bypass_tool_permissions: true,
          // A VibeConfigSchema field added in v3.2.x.
          approval_timeout_seconds: 60,
          enabled_agents: ["explore"],
          active_model: "devstral",
          base_disabled: ["bash"],
          disabled_tools: ["grep"],
          disabled_tool: ["typo"],
          tools: {
            bash: { permission: "always", default_timeout: 30, allowlist: ["ls"] },
            write_file: { permission: "never" },
            edit: { permission: "always" },
          },
        },
      },
      body: "Build things.",
    });
    const logger = createMockLogger();

    const vibeSubagent = VibeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      logger,
    }) as VibeSubagent;
    const parsed = smolToml.parse(vibeSubagent.getBody()) as any;

    expect(parsed).toEqual({
      agent_type: "agent",
      display_name: "Builder",
      description: "Build agent",
      active_model: "devstral",
      // Folded the way Vibe's `migrate_agent_profile_config` does.
      disabled_tools: ["grep", "bash"],
      // Unknown keys stay, as in Vibe, so a typo is reported rather than
      // silently lifting a restriction.
      disabled_tool: ["typo"],
      tools: {
        bash: { default_timeout: 30 },
        write_file: { permission: "never" },
      },
      system_prompt_id: "builder",
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = logger.warn.mock.calls[0]?.[0] as string;
    for (const key of [
      "'approval_timeout_seconds'",
      "'bypass_tool_permissions'",
      "'enabled_agents'",
      "'safety'",
      "'tools.bash.allowlist'",
      "'tools.bash.permission'",
      "'tools.edit.permission'",
    ]) {
      expect(message).toContain(key);
    }
  });

  it("should drop and warn about the config fields Vibe added in v3.2.2 to v3.2.9 on an agent_type agent profile", () => {
    const added = {
      experimental_enable_final_message_guidance: true,
      experimental_shared_app_server: true,
      model_system_prompts: { devstral: "cli" },
      pr_archive_on_merge_new_prs: true,
      pr_auto_fix_new_prs: true,
      pr_auto_merge_new_prs: true,
      wake_on_process_end: true,
      experimental_enable_sandbox: true,
      sandbox: { network: "deny" },
      max_resident_sessions: 4,
      headless_keep_processes: true,
      experimental_minimal_harness_prompt: true,
    };
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "builder.md",
      frontmatter: {
        targets: ["vibe"],
        name: "Builder",
        vibe: { agent_type: "agent", active_model: "devstral", thinking: "high", ...added },
      },
      body: "",
    });
    const logger = createMockLogger();

    const vibeSubagent = VibeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      logger,
    }) as VibeSubagent;

    // `thinking` is an agent key (v3.2.5+), not a config field, so it stays.
    expect(smolToml.parse(vibeSubagent.getBody())).toEqual({
      agent_type: "agent",
      display_name: "Builder",
      active_model: "devstral",
      thinking: "high",
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = logger.warn.mock.calls[0]?.[0] as string;
    for (const key of Object.keys(added)) {
      expect(message).toContain(`'${key}'`);
    }
  });

  it.each([
    { agentType: "agent" as const, vibe: { thinking: "high" }, warning: "without 'active_model'" },
    {
      agentType: "subagent" as const,
      vibe: { thinking: "high" },
      warning: "without 'active_model'",
    },
    {
      agentType: "subagent" as const,
      vibe: { active_model: "devstral", thinking: "" },
      warning: "not a thinking level",
    },
  ])(
    "should keep thinking but warn when Vibe would ignore it ($agentType, $warning)",
    ({ agentType, vibe, warning }) => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "thinker.md",
        frontmatter: {
          targets: ["vibe"],
          name: "Thinker",
          vibe: { agent_type: agentType, ...vibe },
        },
        body: "",
      });
      const logger = createMockLogger();

      const vibeSubagent = VibeSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        rulesyncSubagent,
        logger,
      }) as VibeSubagent;

      expect(smolToml.parse(vibeSubagent.getBody()).thinking).toBe(vibe.thinking);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Vibe subagent thinker.md sets 'thinking'`),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(warning));
    },
  );

  it("should write thinking next to active_model without a warning", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "thinker.md",
      frontmatter: {
        targets: ["vibe"],
        name: "Thinker",
        vibe: { active_model: "devstral", thinking: "max" },
      },
      body: "",
    });
    const logger = createMockLogger();

    const vibeSubagent = VibeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      logger,
    }) as VibeSubagent;

    expect(smolToml.parse(vibeSubagent.getBody())).toMatchObject({
      active_model: "devstral",
      thinking: "max",
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should fold base_disabled into disabled_tools on an agent profile without disabled_tools", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "legacy.md",
      frontmatter: {
        targets: ["vibe"],
        name: "Legacy",
        vibe: { agent_type: "agent", base_disabled: ["bash"] },
      },
      body: "",
    });
    const logger = createMockLogger();

    const vibeSubagent = VibeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      logger,
    }) as VibeSubagent;
    const parsed = smolToml.parse(vibeSubagent.getBody()) as any;

    expect(parsed.disabled_tools).toEqual(["bash"]);
    expect(parsed.base_disabled).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each(["ask.toml", "accept-edits.toml", "smart-approve.toml", "auto-approve.toml"])(
    "should never delete the approval-policy override %s, nor import it",
    async (relativeFilePath) => {
      const logger = createMockLogger();

      expect(
        VibeSubagent.forDeletion({
          outputRoot: testDir,
          relativeDirPath: join(".vibe", "agents"),
          relativeFilePath,
          global: true,
        }).isDeletable(),
      ).toBe(false);
      expect(
        await VibeSubagent.isFileOwned({
          outputRoot: testDir,
          relativeDirPath: join(".vibe", "agents"),
          relativeFilePath,
          forDeletion: true,
          logger,
        }),
      ).toBe(false);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(
        await VibeSubagent.isFileOwned({
          outputRoot: testDir,
          relativeDirPath: join(".vibe", "agents"),
          relativeFilePath,
          logger,
        }),
      ).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("is a Vibe approval policy name"),
      );
    },
  );

  it("should keep other agent files deletable and owned", async () => {
    expect(
      VibeSubagent.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".vibe", "agents"),
        relativeFilePath: "reviewer.toml",
      }).isDeletable(),
    ).toBe(true);
    expect(
      await VibeSubagent.isFileOwned({
        outputRoot: testDir,
        relativeDirPath: join(".vibe", "agents"),
        relativeFilePath: "Ask.toml",
      }),
    ).toBe(true);
  });

  it("should keep safety and always permissions on an agent_type subagent profile", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "helper.md",
      frontmatter: {
        targets: ["vibe"],
        name: "Helper",
        vibe: { safety: "yolo", tools: { bash: { permission: "always" } } },
      },
      body: "",
    });
    const logger = createMockLogger();

    const vibeSubagent = VibeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      logger,
    }) as VibeSubagent;
    const parsed = smolToml.parse(vibeSubagent.getBody()) as any;

    expect(parsed.agent_type).toBe("subagent");
    expect(parsed.safety).toBe("yolo");
    expect(parsed.tools.bash.permission).toBe("always");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should import Vibe TOML agents into rulesync subagents with a vibe section", () => {
    const toml = [
      'agent_type = "agent"',
      'display_name = "Red team"',
      'description = "Security review agent"',
      'safety = "safe"',
      'system_prompt = "Review for security issues."',
      'disabled_tools = ["write_file"]',
      "",
      "[tools.bash]",
      'permission = "ask"',
    ].join("\n");

    const vibeSubagent = new VibeSubagent({
      outputRoot: testDir,
      relativeDirPath: join(".vibe", "agents"),
      relativeFilePath: "security-reviewer.toml",
      body: toml,
      fileContent: toml,
    });

    const rulesyncSubagent = vibeSubagent.toRulesyncSubagent();

    expect(rulesyncSubagent.getRelativeFilePath()).toBe("security-reviewer.md");
    expect(rulesyncSubagent.getBody()).toBe("Review for security issues.");
    expect(rulesyncSubagent.getFrontmatter()).toMatchObject({
      targets: ["vibe"],
      name: "Red team",
      description: "Security review agent",
      vibe: {
        agent_type: "agent",
        display_name: "Red team",
        safety: "safe",
        disabled_tools: ["write_file"],
        tools: { bash: { permission: "ask" } },
      },
    });
  });

  it("should root the rulesync subagent at the project, not the tool's output root", () => {
    // A global import reads `~/.vibe/agents/`; the converted file must still
    // land in the project's `.rulesync/subagents/`, not `~/.rulesync/`.
    const toml = ['agent_type = "subagent"', 'system_prompt = "Review."'].join("\n");
    const vibeSubagent = new VibeSubagent({
      outputRoot: join(testDir, "home"),
      relativeDirPath: VibeSubagent.getSettablePaths({ global: true }).relativeDirPath,
      relativeFilePath: "reviewer.toml",
      body: toml,
      fileContent: toml,
      global: true,
    });

    expect(vibeSubagent.toRulesyncSubagent().getOutputRoot()).toBe(".");
  });
});
