import * as smolToml from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { fallbackLogger } from "../../utils/logger.js";
import { KimiCodePermissions } from "./kimi-code-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissions(json: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.jsonc",
    fileContent: JSON.stringify(json),
  });
}

/**
 * Run the write path the processor drives: build from the rulesync source, then
 * merge over whatever is already on disk.
 */
function generate({
  json,
  existingContent = "",
}: {
  json: Record<string, unknown>;
  existingContent?: string;
}): Record<string, unknown> {
  const permissions = KimiCodePermissions.fromRulesyncPermissions({
    outputRoot: ".",
    rulesyncPermissions: rulesyncPermissions(json),
  });
  permissions.setFileContent(existingContent);
  return smolToml.parse(permissions.getFileContent()) as Record<string, unknown>;
}

describe("KimiCodePermissions [permission] section", () => {
  it("should preserve hand-written siblings of rules when the table is regenerated", () => {
    // The gateway replaces the owned `permission` key wholesale and rulesync only
    // authors `rules`, so `dangerous_command_guard` (Kimi Code 0.40.0) must not
    // be deleted — losing it silently re-enables the guard.
    const config = generate({
      json: { permission: { bash: { "git status": "allow" } } },
      existingContent:
        '[permission]\ndangerous_command_guard = false\n\n[[permission.rules]]\ndecision = "allow"\npattern = "Read"\n',
    });

    expect(config.permission).toEqual({
      dangerous_command_guard: false,
      rules: [{ decision: "allow", pattern: "Bash(git status)", scope: "user" }],
    });
  });

  it("should still replace the rules list rather than merging it", () => {
    const config = generate({
      json: { permission: {} },
      existingContent: '[[permission.rules]]\ndecision = "allow"\npattern = "Read"\n',
    });

    expect(config.permission).toEqual({ rules: [] });
  });

  it("should write only the rules table when the existing file has no permission table", () => {
    const config = generate({ json: { permission: {} } });

    expect(config.permission).toEqual({ rules: [] });
  });

  it("should write dangerous_command_guard from the kimi-code override", () => {
    const config = generate({
      json: { permission: {}, "kimi-code": { dangerousCommandGuard: false } },
    });

    expect(config.permission).toEqual({ dangerous_command_guard: false, rules: [] });
  });

  it("should let the authored dangerous_command_guard override the existing value", () => {
    const config = generate({
      json: { permission: {}, "kimi-code": { dangerousCommandGuard: true } },
      existingContent: "[permission]\ndangerous_command_guard = false\n",
    });

    expect(config.permission).toEqual({ dangerous_command_guard: true, rules: [] });
  });

  it("should lift a boolean dangerous_command_guard into the kimi-code override on import", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: "[permission]\ndangerous_command_guard = false\nrules = []\n",
      global: true,
    });
    const imported = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

    expect(imported["kimi-code"]).toEqual({ dangerousCommandGuard: false });
  });

  it("should not lift a non-boolean dangerous_command_guard on import", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: '[permission]\ndangerous_command_guard = "no"\nrules = []\n',
      global: true,
    });
    const imported = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

    expect(imported["kimi-code"]).toBeUndefined();
  });
});

describe("KimiCodePermissions dangerousCommandGuard and allow rules", () => {
  type Rule = { decision: string; pattern: string };

  function run({
    json,
    global = true,
    existingContent = "",
  }: {
    json: Record<string, unknown>;
    global?: boolean;
    existingContent?: string;
  }) {
    const logger = createMockLogger();
    const permissions = KimiCodePermissions.fromRulesyncPermissions({
      outputRoot: ".",
      rulesyncPermissions: rulesyncPermissions(json),
      logger,
      global,
    });
    permissions.setFileContent(existingContent);
    const config = smolToml.parse(permissions.getFileContent()) as {
      permission?: Record<string, unknown> & { rules?: Rule[] };
    };
    return {
      config,
      rules: (config.permission?.rules ?? []).map((r) => `${r.decision} ${r.pattern}`),
      warnings: logger.warn.mock.calls.map((call) => String(call[0])),
    };
  }

  const guard = { dangerousCommandGuard: true };

  it.each([{ global: true }, { global: false }])(
    "should withhold canonical catch-all allows of guarded tools when the guard is on (global: $global)",
    ({ global }) => {
      const { rules, warnings } = run({
        json: {
          permission: {
            bash: { "*": "allow", "git status": "allow", "git push *": "ask", "rm *": "deny" },
            read: { "**": "allow" },
            write: { "**/*": "allow", "src/**": "allow" },
            websearch: { "*": "allow" },
          },
          "kimi-code": guard,
        },
        global,
      });

      expect(rules).toEqual([
        "deny Bash(rm *)",
        "ask Bash(git push *)",
        "allow Bash(git status)",
        "allow WebSearch",
        "allow Write(src/**)",
      ]);
      expect(warnings.filter((w) => w.includes("not writing the allow rules"))).toEqual([
        expect.stringContaining('"Bash", "Read(**)", "Write(**/*)"'),
      ]);
    },
  );

  it.each([{}, { dangerousCommandGuard: false }])(
    "should write the catch-all allow when the guard is not authored as true (%o)",
    (override) => {
      const { rules, warnings } = run({
        json: { permission: { bash: { "*": "allow" } }, "kimi-code": override },
      });

      expect(rules).toEqual(["allow Bash"]);
      expect(warnings).toEqual([]);
    },
  );

  it.each(["Bash", "Bash(*)", "*"])(
    "should keep a native %s allow next to the guard and warn about it",
    (pattern) => {
      const { rules, warnings } = run({
        json: {
          permission: {},
          "kimi-code": { ...guard, rules: [{ decision: "allow", pattern }] },
        },
      });

      expect(rules).toEqual([`allow ${pattern}`]);
      expect(warnings).toEqual([expect.stringContaining("does not cover the calls they match")]);
    },
  );

  it("should not name a withheld allow as missing from the source, nor keep its array form", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => undefined);
    const json = { permission: { bash: { "*": "allow" } }, "kimi-code": guard };

    const project = run({
      json,
      global: false,
      existingContent: '[[permission.rules]]\ndecision = "allow"\npattern = "Bash"\n',
    });
    const user = run({ json, existingContent: '[[permission.allow]]\ntool = "Bash"\n' });

    expect(project.rules).toEqual([]);
    expect(user.config.permission).toEqual({ dangerous_command_guard: true, rules: [] });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("KimiCodePermissions [auto_review] table", () => {
  const autoReview = '[auto_review]\nmodel = "kimi-code/review"\ntimeout_ms = 30000\n';

  it("should keep an existing table on generate", () => {
    const config = generate({ json: { permission: {} }, existingContent: autoReview });

    expect(config.auto_review).toEqual({ model: "kimi-code/review", timeout_ms: 30000 });
  });

  it("should say on import that the table is not imported", () => {
    const logger = createMockLogger();
    new KimiCodePermissions({
      outputRoot: ".",
      fileContent: autoReview,
      global: true,
    }).toRulesyncPermissions({ logger });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`[auto_review]`"));
  });
});

describe("KimiCodePermissions rule import", () => {
  function importRules(fileContent: string): unknown {
    const permissions = new KimiCodePermissions({ outputRoot: ".", fileContent, global: true });
    return JSON.parse(permissions.toRulesyncPermissions().getFileContent())["kimi-code"]?.rules;
  }

  it("should fold rules that name the tool separately into Tool(arg) patterns", () => {
    const rules = importRules(
      [
        "[[permission.rules]]",
        'decision = "deny"',
        'tool = "Bash"',
        'match = "rm -rf*"',
        "",
        "[[permission.rules]]",
        'decision = "ask"',
        'tool = "Read"',
        'pattern = "/etc/**"',
        'reason = "system files"',
        "",
        "[[permission.rules]]",
        'decision = "allow"',
        'tool = "Grep"',
        "",
        "[[permission.rules]]",
        'decision = "allow"',
        'pattern = "Glob"',
        "",
      ].join("\n"),
    );

    expect(rules).toEqual([
      { decision: "deny", pattern: "Bash(rm -rf*)" },
      { decision: "ask", pattern: "Read(/etc/**)", reason: "system files" },
      { decision: "allow", pattern: "Grep" },
      { decision: "allow", pattern: "Glob" },
    ]);
  });

  it("should prefer match over pattern when a rule carries both, as Kimi does", () => {
    const rules = importRules(
      '[[permission.rules]]\ndecision = "deny"\ntool = "Bash"\nmatch = "rm *"\npattern = "ls *"\n',
    );

    expect(rules).toEqual([{ decision: "deny", pattern: "Bash(rm *)" }]);
  });

  it("should regenerate folded rules in the pattern form Kimi reads identically", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: '[[permission.rules]]\ndecision = "deny"\ntool = "Bash"\nmatch = "rm -rf*"\n',
      global: true,
    });
    const json = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

    expect(generate({ json }).permission).toEqual({
      rules: [{ decision: "deny", pattern: "Bash(rm -rf*)" }],
    });
  });
});

describe("KimiCodePermissions [tools] section", () => {
  it("should write the authored enable and disable lists", () => {
    const config = generate({
      json: {
        permission: {},
        "kimi-code": { tools: { enabled: ["Bash", "Read"], disabled: ["mcp__github__*"] } },
      },
    });

    expect(config.tools).toEqual({ enabled: ["Bash", "Read"], disabled: ["mcp__github__*"] });
  });

  it("should preserve the sibling list when only one is authored", () => {
    // The gateway replaces an owned key wholesale and `tools` is a table, so a
    // partial override must not delete the other documented list.
    const config = generate({
      json: { permission: {}, "kimi-code": { tools: { enabled: ["Bash"] } } },
      existingContent: '[tools]\ndisabled = ["EnterPlanMode"]\n',
    });

    expect(config.tools).toEqual({ enabled: ["Bash"], disabled: ["EnterPlanMode"] });
  });

  it("should leave an existing section untouched when no tools override is authored", () => {
    const config = generate({
      json: { permission: {} },
      existingContent: '[tools]\ndisabled = ["EnterPlanMode"]\n',
    });

    expect(config.tools).toEqual({ disabled: ["EnterPlanMode"] });
  });

  it("should preserve keys in the section that rulesync does not manage", () => {
    const config = generate({
      json: { permission: {}, "kimi-code": { tools: { disabled: ["mcp__github__*"] } } },
      existingContent: '[tools]\nenabled = ["Bash"]\nsome_future_key = true\nmax_concurrent = 4\n',
    });

    expect(config.tools).toEqual({
      enabled: ["Bash"],
      disabled: ["mcp__github__*"],
      some_future_key: true,
      max_concurrent: 4,
    });
  });

  it("should leave a mistyped list exactly as authored rather than deleting it", () => {
    const config = generate({
      json: { permission: {}, "kimi-code": { tools: { enabled: ["Bash"] } } },
      existingContent: '[tools]\ndisabled = "NotAList"\n',
    });

    expect(config.tools).toEqual({ enabled: ["Bash"], disabled: "NotAList" });
  });

  it.each([
    { name: "an absent tools block", override: {} },
    { name: "an empty tools block", override: { tools: {} } },
    { name: "a non-record tools value", override: { tools: "nope" } },
  ])("should not write the section for $name", ({ override }) => {
    const config = generate({ json: { permission: {}, "kimi-code": override } });

    expect(config.tools).toBeUndefined();
  });

  it("should keep an empty allowlist, which admits nothing rather than everything", () => {
    // For Kimi `enabled = []` is an allowlist matching no tool — the strictest
    // setting there is — while an absent key means no allowlist at all.
    const config = generate({
      json: { permission: {}, "kimi-code": { tools: { enabled: [] } } },
    });

    expect(config.tools).toEqual({ enabled: [] });
  });

  it("should not delete a user's empty allowlist when the override says nothing", () => {
    const config = generate({
      json: { permission: {} },
      existingContent: '[tools]\nenabled = []\ndisabled = ["Bash"]\n',
    });

    expect(config.tools).toEqual({ enabled: [], disabled: ["Bash"] });
  });

  it("should name the file and the override when a value cannot be serialized", () => {
    // The override is a passthrough block, so a value TOML cannot represent
    // reaches the serializer; smol-toml's own message names neither.
    expect(() =>
      generate({
        json: {
          permission: {},
          "kimi-code": { tools: { enabled: ["Bash"], future_list: [null] } },
        },
      }),
    ).toThrow(/kimi-code\.tools/);
  });

  it("should round-trip an empty allowlist rather than losing it on import", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: "[tools]\nenabled = []\n",
      global: true,
    });

    const imported = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

    expect(imported["kimi-code"].tools).toEqual({ enabled: [] });
  });

  it("should leave a hand-written value of an unexpected type out of the import", () => {
    // It stays in config.toml — the merge preserves it — but the override
    // schema only models string lists.
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: '[tools]\nenabled = ["Bash"]\ndisabled = "NotAList"\n',
      global: true,
    });

    const imported = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

    expect(imported["kimi-code"].tools).toEqual({ enabled: ["Bash"] });
  });

  it("should round-trip the section back into the kimi-code override on import", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: '[tools]\nenabled = ["Bash"]\ndisabled = ["mcp__github__*"]\n',
      global: true,
    });

    const imported = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

    expect(imported["kimi-code"].tools).toEqual({
      enabled: ["Bash"],
      disabled: ["mcp__github__*"],
    });
  });
});

describe("KimiCodePermissions [skills] section", () => {
  const skillsConfig = [
    { name: "review-pr", enabled: false },
    { path: "/home/me/.agents/skills/deploy/SKILL.md", enabled: false },
  ];

  it("should write the authored [[skills.config]] entries", () => {
    const permissions = KimiCodePermissions.fromRulesyncPermissions({
      outputRoot: ".",
      rulesyncPermissions: rulesyncPermissions({
        permission: {},
        "kimi-code": { skills: { config: skillsConfig } },
      }),
    });
    permissions.setFileContent("");

    expect(permissions.getFileContent()).toContain("[[skills.config]]");
    expect(smolToml.parse(permissions.getFileContent()).skills).toEqual({ config: skillsConfig });
  });

  it("should replace the existing entries but keep sibling keys rulesync does not author", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    // Shallow, like the Codex CLI `skills` override: the authored list wins
    // as a whole, while a key rulesync does not author survives.
    const config = generate({
      json: { permission: {}, "kimi-code": { skills: { config: skillsConfig } } },
      existingContent:
        '[skills]\nsome_future_key = true\n\n[[skills.config]]\nname = "old"\nenabled = false\n\n[[skills.config]]\nname = "review-pr"\nenabled = false\n',
    });

    expect(config.skills).toEqual({ some_future_key: true, config: skillsConfig });
    // Dropping `old` turns that skill back on, so the warning names it alone.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Kimi Code permissions: replacing [[skills.config]] entries in .kimi-code/config.toml that are not in the Rulesync source: name "old" (enabled = false). Run `rulesync import --targets kimi-code --features permissions --global` first to keep them.',
    );
    warn.mockRestore();
  });

  it("should not warn when the authored list keeps every existing entry", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const config = generate({
      json: { permission: {}, "kimi-code": { skills: { config: skillsConfig } } },
      existingContent: '[[skills.config]]\nname = "review-pr"\nenabled = false\n',
    });

    expect(config.skills).toEqual({ config: skillsConfig });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("should leave an existing section untouched when no skills override is authored", () => {
    const config = generate({
      json: { permission: {} },
      existingContent: '[[skills.config]]\nname = "review-pr"\nenabled = false\n',
    });

    expect(config.skills).toEqual({ config: [{ name: "review-pr", enabled: false }] });
  });

  it.each([
    { name: "no name or path", entry: { enabled: false } },
    { name: "both name and path", entry: { name: "a", path: "/a/SKILL.md", enabled: false } },
    { name: "an empty name", entry: { name: "", enabled: false } },
    { name: "no enabled", entry: { name: "review-pr" } },
  ])("should reject an entry with $name in the rulesync schema", ({ entry }) => {
    const permissions = new RulesyncPermissions({
      outputRoot: ".",
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.jsonc",
      fileContent: JSON.stringify({
        permission: {},
        "kimi-code": { skills: { config: [entry] } },
      }),
      validate: false,
    });

    expect(permissions.validate().success).toBe(false);
  });

  it("should round-trip the section back into the kimi-code override on import", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: [
        "[[skills.config]]",
        'name = "review-pr"',
        "enabled = false",
        "",
        "[[skills.config]]",
        'path = "/home/me/.agents/skills/deploy/SKILL.md"',
        "enabled = false",
        "",
      ].join("\n"),
      global: true,
    });

    const imported = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

    expect(imported["kimi-code"].skills).toEqual({ config: skillsConfig });
    expect(generate({ json: imported }).skills).toEqual({ config: skillsConfig });
  });

  it("should drop an entry Kimi would reject on import with a warning", () => {
    const logger = createMockLogger();
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: [
        "[[skills.config]]",
        'name = "review-pr"',
        "enabled = false",
        "",
        "[[skills.config]]",
        'name = "no-enabled"',
        "",
      ].join("\n"),
      global: true,
    });

    const imported = JSON.parse(permissions.toRulesyncPermissions({ logger }).getFileContent());

    expect(imported["kimi-code"].skills).toEqual({
      config: [{ name: "review-pr", enabled: false }],
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('{"name":"no-enabled"}'));
  });

  it("should skip the override at project scope with a warning", () => {
    const logger = createMockLogger();
    const permissions = KimiCodePermissions.fromRulesyncPermissions({
      outputRoot: ".",
      rulesyncPermissions: rulesyncPermissions({
        permission: { bash: { "git status": "allow" } },
        "kimi-code": { skills: { config: skillsConfig } },
      }),
      logger,
      global: false,
    });
    permissions.setFileContent("");

    expect(smolToml.parse(permissions.getFileContent()).skills).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "Kimi Code permissions: kimi-code.skills only take effect in the user config.toml, so they are skipped for .kimi-code/local.toml. Generate with --global to write them.",
    );
  });

  it("should not import [skills] from the project local.toml", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: '[[skills.config]]\nname = "review-pr"\nenabled = false\n',
      global: false,
    });

    expect(
      JSON.parse(permissions.toRulesyncPermissions().getFileContent())["kimi-code"],
    ).toBeUndefined();
  });
});

describe("KimiCodePermissions tool names that match Object.prototype members", () => {
  it("skips a category named like a prototype member as unsupported", () => {
    const parsed = generate({
      json: { permission: { bash: { ls: "allow" }, toString: { "*": "allow" } } },
    });

    expect((parsed.permission as { rules: unknown[] }).rules).toEqual([
      { decision: "allow", pattern: "Bash(ls)", scope: "user" },
    ]);
  });
});

describe("KimiCodePermissions rule precedence warnings", () => {
  function warningsFor(json: Record<string, unknown>): string[] {
    const logger = createMockLogger();
    KimiCodePermissions.fromRulesyncPermissions({
      outputRoot: ".",
      rulesyncPermissions: rulesyncPermissions(json),
      logger,
    });
    return logger.warn.mock.calls.map((call) => String(call[0]));
  }

  it("warns when an override allow is outranked by a canonical deny on the bare tool", () => {
    const warnings = warningsFor({
      permission: { bash: { "*": "deny" } },
      "kimi-code": { rules: [{ decision: "allow", pattern: "Bash(git status)" }] },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('allow rule for "Bash(git status)" never takes effect');
    expect(warnings[0]).toContain('deny rule "Bash"');
  });

  it("warns when an override ask is outranked by a later override deny with the same pattern", () => {
    const warnings = warningsFor({
      permission: {},
      "kimi-code": {
        rules: [
          { decision: "ask", pattern: "Read(.env)" },
          { decision: "deny", pattern: "Read(.env)" },
        ],
      },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ask rule for "Read(.env)"');
  });

  it("does not warn when the stricter rule names a different tool or an unrelated pattern", () => {
    expect(
      warningsFor({
        permission: { bash: { "rm *": "deny" }, read: { "*": "deny" } },
        "kimi-code": { rules: [{ decision: "allow", pattern: "Bash(git status)" }] },
      }),
    ).toEqual([]);
  });

  it("warns when a canonical allow is outranked by a canonical deny on the bare tool", () => {
    const warnings = warningsFor({
      permission: { bash: { "*": "deny", "git status": "allow" } },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('allow rule for "Bash(git status)" never takes effect');
  });

  it("does not warn about an override rule outranked only by an equal or weaker rule", () => {
    expect(
      warningsFor({
        permission: { bash: { "*": "allow" } },
        "kimi-code": { rules: [{ decision: "ask", pattern: "Bash(git push)" }] },
      }),
    ).toEqual([]);
  });

  it("warns about scopes Kimi ignores in config.toml and keeps the rule as authored", () => {
    const logger = createMockLogger();
    const permissions = KimiCodePermissions.fromRulesyncPermissions({
      outputRoot: ".",
      rulesyncPermissions: rulesyncPermissions({
        permission: {},
        "kimi-code": {
          rules: [
            { decision: "allow", pattern: "Bash(ls)", scope: "turn-override" },
            { decision: "deny", pattern: "Write", scope: "session-runtime" },
            { decision: "deny", pattern: "Edit", scope: "project" },
          ],
        },
      }),
      logger,
    });
    const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
    // The ignored-scope allow is not reported again as shadowed by nothing,
    // and the `Edit` deny is not a shadow target.
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('scope "turn-override"');
    expect(warnings[1]).toContain('scope "session-runtime"');
    const parsed = smolToml.parse(permissions.getFileContent()) as {
      permission: { rules: Array<{ scope?: string }> };
    };
    expect(parsed.permission.rules.map((rule) => rule.scope)).toEqual([
      "turn-override",
      "session-runtime",
      "project",
    ]);
  });

  it("does not treat a rule with an ignored scope as outranking another", () => {
    const warnings = warningsFor({
      permission: {},
      "kimi-code": {
        rules: [
          { decision: "deny", pattern: "Bash", scope: "session-runtime" },
          { decision: "allow", pattern: "Bash(ls)" },
          { decision: "allow", pattern: "Read", scope: "turn-override" },
          { decision: "deny", pattern: "Read" },
        ],
      },
    });
    // Two ignored-scope warnings and no shadow warning: the ignored deny does
    // not outrank `Bash(ls)`, and the ignored `Read` allow is not reported twice.
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('scope "session-runtime"');
    expect(warnings[1]).toContain('scope "turn-override"');
  });
});

describe("KimiCodePermissions legacy [permission] array form", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function importRules(fileContent: string): unknown {
    const permissions = new KimiCodePermissions({ outputRoot: ".", fileContent, global: true });
    return JSON.parse(permissions.toRulesyncPermissions().getFileContent())["kimi-code"]?.rules;
  }

  it("should lift the deny / allow / ask arrays after rules, in the order Kimi reads them", () => {
    const rules = importRules(
      [
        "[[permission.ask]]",
        'tool = "Bash"',
        "",
        "[[permission.rules]]",
        'decision = "allow"',
        'pattern = "Read"',
        "",
        "[[permission.allow]]",
        'tool = "Grep"',
        'reason = "search"',
        "",
        "[[permission.deny]]",
        'tool = "Bash"',
        'match = "rm -rf*"',
        "",
      ].join("\n"),
    );

    expect(rules).toEqual([
      { decision: "allow", pattern: "Read" },
      { decision: "deny", pattern: "Bash(rm -rf*)" },
      { decision: "allow", pattern: "Grep", reason: "search" },
      { decision: "ask", pattern: "Bash" },
    ]);
  });

  it("should take the decision from the key rather than from the entry", () => {
    const rules = importRules('[permission.deny]\ndecision = "allow"\npattern = "Bash(rm *)"\n');

    expect(rules).toEqual([{ decision: "deny", pattern: "Bash(rm *)" }]);
  });

  it("should remove the arrays on generate once all their rules are generated", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const config = generate({
      json: { permission: { bash: { "rm *": "deny" } } },
      existingContent:
        '[permission]\ndangerous_command_guard = false\n\n[[permission.deny]]\ntool = "Bash"\nmatch = "rm *"\n',
    });

    expect(config.permission).toEqual({
      dangerous_command_guard: false,
      rules: [{ decision: "deny", pattern: "Bash(rm *)", scope: "user" }],
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("should read a single table under rules, which Kimi wraps into a list", () => {
    const rules = importRules('[permission.rules]\ndecision = "deny"\npattern = "Bash(rm *)"\n');

    expect(rules).toEqual([{ decision: "deny", pattern: "Bash(rm *)" }]);
  });

  it("should keep the arrays with a warning while some of their rules are not generated", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const config = generate({
      json: { permission: { read: { "*": "allow" } } },
      existingContent: '[[permission.deny]]\ntool = "Bash"\nmatch = "rm *"\n',
    });

    expect(config.permission).toEqual({
      deny: [{ tool: "Bash", match: "rm *" }],
      rules: [{ decision: "allow", pattern: "Read", scope: "user" }],
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("deny Bash(rm *)");
    expect(String(warn.mock.calls[0]?.[0])).toContain("--global");
  });

  it("should not count a generated rule with a scope Kimi ignores as covering an array rule", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const config = generate({
      json: {
        permission: {},
        "kimi-code": {
          rules: [{ decision: "deny", pattern: "Bash(rm *)", scope: "session-runtime" }],
        },
      },
      existingContent: '[[permission.deny]]\ntool = "Bash"\nmatch = "rm *"\n',
    });

    expect(config.permission).toMatchObject({ deny: [{ tool: "Bash", match: "rm *" }] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("deny Bash(rm *)"));
  });

  it("should remove an array whose only rule has a scope Kimi ignores", () => {
    const config = generate({
      json: { permission: {} },
      existingContent: '[[permission.deny]]\npattern = "Bash(rm *)"\nscope = "session-runtime"\n',
    });

    expect(config.permission).toEqual({ rules: [] });
  });

  it("should read a generated rule's pattern the way Kimi does when deciding coverage", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const config = generate({
      json: {
        permission: {},
        "kimi-code": { rules: [{ decision: "deny", pattern: "rm *", tool: "Bash" }] },
      },
      existingContent: '[[permission.deny]]\ntool = "Bash"\nmatch = "rm *"\n',
    });

    expect(config.permission).not.toHaveProperty("deny");
    expect(warn).not.toHaveBeenCalled();
  });

  it("should round-trip array-form rules through import and generate", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: '[[permission.deny]]\ntool = "Bash"\nmatch = "rm *"\n',
      global: true,
    });
    const json = JSON.parse(permissions.toRulesyncPermissions().getFileContent());

    expect(
      generate({
        json,
        existingContent: '[[permission.deny]]\ntool = "Bash"\nmatch = "rm *"\n',
      }).permission,
    ).toEqual({ rules: [{ decision: "deny", pattern: "Bash(rm *)" }] });
  });
});

describe("KimiCodePermissions project scope (.kimi-code/local.toml)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function generateProject({
    json,
    existingContent = "",
    logger,
  }: {
    json: Record<string, unknown>;
    existingContent?: string;
    logger?: ReturnType<typeof createMockLogger>;
  }): { permissions: KimiCodePermissions; config: Record<string, unknown> } {
    const permissions = KimiCodePermissions.fromRulesyncPermissions({
      outputRoot: ".",
      rulesyncPermissions: rulesyncPermissions(json),
      logger,
      global: false,
    });
    permissions.setFileContent(existingContent);
    return {
      permissions,
      config: smolToml.parse(permissions.getFileContent()) as Record<string, unknown>,
    };
  }

  it("should target .kimi-code/local.toml", () => {
    expect(KimiCodePermissions.getSettablePaths({ global: false })).toEqual({
      relativeDirPath: ".kimi-code",
      relativeFilePath: "local.toml",
    });
  });

  it("should write canonical rules with the project scope", () => {
    const { config } = generateProject({
      json: { permission: { bash: { "git status": "allow", "rm *": "deny" } } },
    });

    expect(config).toEqual({
      permission: {
        rules: [
          { decision: "deny", pattern: "Bash(rm *)", scope: "project" },
          { decision: "allow", pattern: "Bash(git status)", scope: "project" },
        ],
      },
    });
  });

  it("should skip allow and ask override rules with a scope the project file rejects", () => {
    const logger = createMockLogger();
    const { config } = generateProject({
      json: {
        permission: {},
        "kimi-code": {
          rules: [
            { decision: "allow", pattern: "Read" },
            { decision: "allow", pattern: "Grep", scope: "user" },
            { decision: "allow", pattern: "Bash", scope: "session-runtime" },
            { decision: "ask", pattern: "Write", scope: "turn-override" },
          ],
        },
      },
      logger,
    });

    expect(config.permission).toEqual({
      rules: [
        { decision: "allow", pattern: "Read" },
        { decision: "allow", pattern: "Grep", scope: "user" },
      ],
    });
    const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((warning) => warning.includes('scope "session-runtime"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('scope "turn-override"'))).toBe(true);
  });

  it("should keep a deny override rule with a rejected scope as a project rule", () => {
    const logger = createMockLogger();
    const { config } = generateProject({
      json: {
        permission: {},
        "kimi-code": {
          rules: [{ decision: "deny", pattern: "Bash(rm *)", scope: "session-runtime" }],
        },
      },
      logger,
    });

    expect(config.permission).toEqual({
      rules: [{ decision: "deny", pattern: "Bash(rm *)", scope: "project" }],
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('with scope "project"'));
  });

  it("should warn about existing rules a regeneration drops from local.toml", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    generateProject({
      json: { permission: { read: { "*": "allow" } } },
      existingContent: [
        "[[permission.rules]]",
        'decision = "allow"',
        'pattern = "Read"',
        'scope = "project"',
        "",
        "[[permission.rules]]",
        'decision = "allow"',
        'pattern = "Bash(npm test)"',
        'scope = "project"',
        "",
      ].join("\n"),
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("allow Bash(npm test)");
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("allow Read");
  });

  it("should keep other [permission] keys of local.toml without a warning", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const { config } = generateProject({
      json: { permission: { read: { "*": "allow" } } },
      existingContent: '[[permission.deny]]\ntool = "Bash"\n',
    });

    expect(config.permission).toEqual({
      deny: [{ tool: "Bash" }],
      rules: [{ decision: "allow", pattern: "Read", scope: "project" }],
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("should skip the user-config overrides with a warning", () => {
    const logger = createMockLogger();
    const { config } = generateProject({
      json: {
        permission: { read: { "*": "allow" } },
        "kimi-code": {
          defaultPermissionMode: "yolo",
          dangerousCommandGuard: false,
          tools: { disabled: ["Bash"] },
        },
      },
      logger,
    });

    expect(config).toEqual({
      permission: { rules: [{ decision: "allow", pattern: "Read", scope: "project" }] },
    });
    const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
    expect(
      warnings.some((warning) =>
        warning.includes(
          "kimi-code.defaultPermissionMode, kimi-code.dangerousCommandGuard, kimi-code.tools",
        ),
      ),
    ).toBe(true);
  });

  it("should keep the rest of local.toml and replace only the rules", () => {
    const { config } = generateProject({
      json: { permission: { read: { "*": "allow" } } },
      existingContent:
        '[workspace]\nadditional_dir = ["/tmp/shared"]\n\n[[permission.rules]]\ndecision = "allow"\npattern = "Bash"\n',
    });

    expect(config).toEqual({
      workspace: { additional_dir: ["/tmp/shared"] },
      permission: { rules: [{ decision: "allow", pattern: "Read", scope: "project" }] },
    });
  });

  it("should remove the permission table when no rules are left", () => {
    const { config } = generateProject({
      json: { permission: {} },
      existingContent:
        '[workspace]\nadditional_dir = ["/tmp/shared"]\n\n[[permission.rules]]\ndecision = "allow"\npattern = "Bash"\n',
    });

    expect(config).toEqual({ workspace: { additional_dir: ["/tmp/shared"] } });
  });

  it("should not create local.toml for an empty source", () => {
    const { permissions } = generateProject({ json: { permission: {} } });

    expect(permissions.getFileContent().trim()).toBe("");
    expect(permissions.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
  });

  it("should import only the rules from local.toml", () => {
    const permissions = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: [
        'default_permission_mode = "yolo"',
        "",
        "[permission]",
        "dangerous_command_guard = false",
        "",
        "[[permission.rules]]",
        'decision = "allow"',
        'pattern = "Read"',
        'scope = "project"',
        "",
        "[[permission.deny]]",
        'tool = "Bash"',
        "",
      ].join("\n"),
      global: false,
    });

    expect(JSON.parse(permissions.toRulesyncPermissions().getFileContent())).toEqual({
      permission: {},
      "kimi-code": { rules: [{ decision: "allow", pattern: "Read", scope: "project" }] },
    });
  });

  it("should preserve non-rule kimi-code keys and other blocks when merging a project import", () => {
    const projectImport = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: [
        "[[permission.rules]]",
        'decision = "allow"',
        'pattern = "Read"',
        'scope = "project"',
        "",
      ].join("\n"),
      global: false,
    });
    const existing = {
      permission: { bash: { "git status": "allow" } },
      "kimi-code": {
        dangerousCommandGuard: false,
        defaultPermissionMode: "yolo",
        tools: { disabled: ["WebSearch"] },
        skills: { config: [{ name: "review-pr", enabled: false }] },
        permission: { bash: { "rm *": "deny" } },
        customKey: "keep-me",
        rules: [{ decision: "deny", pattern: "Bash(old *)", scope: "project" }],
      },
      claudecode: { permission: { read: { "*": "allow" } } },
    };

    const merged = RulesyncPermissions.mergeImportedJson({
      existing,
      imported: JSON.parse(projectImport.toRulesyncPermissions().getFileContent()),
      toolTarget: "kimi-code",
      keptBlock: (blocks) => projectImport.getOverrideValuesNotRead(blocks),
    });

    expect(merged).toEqual({
      permission: { bash: { "git status": "allow" } },
      "kimi-code": {
        dangerousCommandGuard: false,
        defaultPermissionMode: "yolo",
        tools: { disabled: ["WebSearch"] },
        skills: { config: [{ name: "review-pr", enabled: false }] },
        permission: { bash: { "rm *": "deny" } },
        customKey: "keep-me",
        rules: [{ decision: "allow", pattern: "Read", scope: "project" }],
      },
      claudecode: { permission: { read: { "*": "allow" } } },
    });
  });

  it("should keep non-rule kimi-code keys and drop old rules when local.toml has no rules", () => {
    const emptyProjectImport = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: '[workspace]\nadditional_dir = ["/tmp/shared"]\n',
      global: false,
    });
    const withGuard = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: {},
        "kimi-code": {
          dangerousCommandGuard: false,
          rules: [{ decision: "deny", pattern: "Bash(old *)", scope: "project" }],
        },
      },
      imported: JSON.parse(emptyProjectImport.toRulesyncPermissions().getFileContent()),
      toolTarget: "kimi-code",
      keptBlock: (blocks) => emptyProjectImport.getOverrideValuesNotRead(blocks),
    });
    expect(withGuard).toEqual({
      permission: {},
      "kimi-code": { dangerousCommandGuard: false },
    });

    const rulesOnly = RulesyncPermissions.mergeImportedJson({
      existing: {
        permission: {},
        "kimi-code": {
          rules: [{ decision: "deny", pattern: "Bash(old *)", scope: "project" }],
        },
      },
      imported: JSON.parse(emptyProjectImport.toRulesyncPermissions().getFileContent()),
      toolTarget: "kimi-code",
      keptBlock: (blocks) => emptyProjectImport.getOverrideValuesNotRead(blocks),
    });
    expect(rulesOnly).toEqual({ permission: {} });
  });

  it("should handle absent or empty kimi-code blocks and keep global import behavior", () => {
    const projectImport = new KimiCodePermissions({
      outputRoot: ".",
      fileContent:
        '[[permission.rules]]\ndecision = "allow"\npattern = "Read"\nscope = "project"\n',
      global: false,
    });
    for (const existing of [{ permission: {} }, { permission: {}, "kimi-code": {} }]) {
      expect(
        RulesyncPermissions.mergeImportedJson({
          existing,
          imported: JSON.parse(projectImport.toRulesyncPermissions().getFileContent()),
          toolTarget: "kimi-code",
          keptBlock: (blocks) => projectImport.getOverrideValuesNotRead(blocks),
        }),
      ).toEqual({
        permission: {},
        "kimi-code": { rules: [{ decision: "allow", pattern: "Read", scope: "project" }] },
      });
    }

    const globalImport = new KimiCodePermissions({
      outputRoot: ".",
      fileContent: '[[permission.rules]]\ndecision = "allow"\npattern = "Read"\nscope = "user"\n',
      global: true,
    });
    expect(
      globalImport.getOverrideValuesNotRead({
        existingBlock: { dangerousCommandGuard: false, defaultPermissionMode: "yolo" },
      }),
    ).toEqual({});
    expect(
      RulesyncPermissions.mergeImportedJson({
        existing: {
          permission: {},
          "kimi-code": { dangerousCommandGuard: false, defaultPermissionMode: "yolo" },
        },
        imported: JSON.parse(globalImport.toRulesyncPermissions().getFileContent()),
        toolTarget: "kimi-code",
        keptBlock: (blocks) => globalImport.getOverrideValuesNotRead(blocks),
      }),
    ).toEqual({
      permission: {},
      "kimi-code": { rules: [{ decision: "allow", pattern: "Read", scope: "user" }] },
    });
  });
});
