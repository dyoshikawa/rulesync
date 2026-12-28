import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import type { PermissionAction } from "../../types/permissions.js";
import {
  bashRulesHonoringAllTools,
  collectShellCommandRules,
  collectUnenforcedAllToolsPatterns,
  createShadowingRestrictionsTest,
  mayCompareCommands,
  honorAllToolsOnBash,
  partitionCommandRules,
  resolveShellCommandLists,
  warnAboutUnwrittenCommandRules,
  withLegacyPrefixRestrictions,
} from "./shell-command-categories.js";

const bashRule = (pattern: string, action: PermissionAction) => ({
  pattern,
  action,
  fromAllToolsCategory: false,
});

const allToolsRule = (pattern: string, action: PermissionAction) => ({
  pattern,
  action,
  fromAllToolsCategory: true,
});

describe("collectShellCommandRules", () => {
  it("collects every bash rule in the order it was written", () => {
    const { rules, foreignRestrictingCategories } = collectShellCommandRules({
      bash: { "git *": "allow", "npm *": "ask", "rm -rf *": "deny" },
    });

    expect(rules).toEqual([
      bashRule("git *", "allow"),
      bashRule("npm *", "ask"),
      bashRule("rm -rf *", "deny"),
    ]);
    expect(foreignRestrictingCategories).toEqual([]);
  });

  it("collects the all-tools category's restricting rules", () => {
    // A `deny` written under `*` covers shell commands too. Dropping it would
    // leave an adapter auto-approving the very command the file blocks.
    const { rules } = collectShellCommandRules({
      "*": { "rm *": "deny", "npm *": "ask" },
      bash: { "rm *": "allow" },
    });

    expect(rules).toEqual([
      allToolsRule("rm *", "deny"),
      allToolsRule("npm *", "ask"),
      bashRule("rm *", "allow"),
    ]);
  });

  it("does not report the all-tools category as a foreign restriction", () => {
    // It is no longer a restriction the adapters cannot express, so the
    // "cannot be represented" warning must not name it.
    const { foreignRestrictingCategories } = collectShellCommandRules({
      "*": { "rm *": "deny", "npm *": "ask" },
    });

    expect(foreignRestrictingCategories).toEqual([]);
  });

  it("never collects the all-tools category's allow rules", () => {
    // A pattern under `*` need not be a command at all, so carrying it in the
    // permissive direction would grant something the author never said about
    // commands.
    const { rules } = collectShellCommandRules({
      "*": { "src/**": "allow" },
      bash: { "git *": "allow" },
    });

    expect(rules).toEqual([bashRule("git *", "allow")]);
  });

  it("reports only the other categories that carry a deny or an ask rule", () => {
    const { rules, foreignRestrictingCategories } = collectShellCommandRules({
      read: { "src/**": "allow" },
      write: { "secrets/**": "deny" },
      webfetch: { "*": "ask" },
      mcp__github: { "*": "deny" },
    });

    expect(rules).toEqual([]);
    // `read` carries only an allow, so it restricts nothing and is left out.
    expect(foreignRestrictingCategories).toEqual(["write", "webfetch", "mcp__github"]);
  });

  it("reports the all-tools allow patterns it read past", () => {
    const { rules, ignoredAllToolsAllowPatterns } = collectShellCommandRules({
      "*": { "git *": "allow", "rm *": "deny" },
    });

    expect(rules).toEqual([{ pattern: "rm *", action: "deny", fromAllToolsCategory: true }]);
    expect(ignoredAllToolsAllowPatterns).toEqual(["git *"]);
  });

  it("returns nothing for an empty config", () => {
    expect(collectShellCommandRules({})).toEqual({
      rules: [],
      foreignRestrictingCategories: [],
      ignoredAllToolsAllowPatterns: [],
    });
  });
});

describe("createShadowingRestrictionsTest", () => {
  it("withholds allows potentially covered by a numeric brace-range restriction", () => {
    // A downstream shell can expand {1..3}; the intersection checker only
    // understands glob characters and must never treat the braces literally.
    const shadowed = createShadowingRestrictionsTest([allToolsRule("backup-{1..3}.sh", "deny")]);
    expect(shadowed("backup-2.sh")).toEqual(["backup-{1..3}.sh"]);
    expect(shadowed("unrelated.sh")).toEqual(["backup-{1..3}.sh"]);
  });

  it.each([
    ["rm -rf {build,${OUT}}", "rm -rf build"],
    ["git {push,{fetch}}", "git push"],
    ["x{a,{b}}", "xa"],
    ["x{{a},b}", "xb"],
  ])("withholds allows covered by a nested brace restriction %s", (pattern, allow) => {
    // Nested groups (including an inner literal group) are not reliably
    // recognized by a flat regex. Widen only for the overlap comparison.
    const shadowed = createShadowingRestrictionsTest([allToolsRule(pattern, "deny")]);

    expect(shadowed(allow)).toEqual([pattern]);
    expect(shadowed("unrelated-command")).toEqual([pattern]);
  });

  it("withholds allows covered by a restriction with a variable reference", () => {
    // `${OUT}` has no comma, so a check that widens only brace alternations
    // would compare it literally and let `rm -rf build` through.
    const shadowed = createShadowingRestrictionsTest([allToolsRule("rm -rf ${OUT}", "deny")]);

    expect(shadowed("rm -rf build")).toEqual(["rm -rf ${OUT}"]);
    expect(shadowed("unrelated-command")).toEqual(["rm -rf ${OUT}"]);
  });

  it("withholds an expanding brace allow when a plain restriction could cover it", () => {
    const shadowed = createShadowingRestrictionsTest([allToolsRule("rm -rf build", "deny")]);

    expect(shadowed("rm -rf {build,${OUT}}")).toEqual(["rm -rf build"]);
  });

  it("compares the two patterns in both directions", () => {
    // The stricter rule wins whatever its width, so a broad restriction covers
    // a narrow allow and a broad allow is covered by a narrow restriction.
    const shadowing = createShadowingRestrictionsTest([
      allToolsRule("*", "ask"),
      bashRule("npm publish", "ask"),
    ]);

    // The answer names the restrictions that reached the allow rule, so a
    // caller can report both what it withheld and what withheld it.
    expect(shadowing("git *")).toEqual(["*"]);
    expect(shadowing("npm *")).toEqual(["*", "npm publish"]);
  });

  it("catches a restriction that crosses an allow without covering it", () => {
    // Neither pattern's text matches the other, yet every `git ... --force`
    // command matches both — which is the pair the author meant to restrict.
    const shadowing = createShadowingRestrictionsTest([allToolsRule("* --force", "ask")]);

    expect(shadowing("git *").length).toBeGreaterThan(0);
  });

  it("leaves an allow no restriction reaches alone", () => {
    const shadowing = createShadowingRestrictionsTest([bashRule("npm publish", "ask")]);

    expect(shadowing("git *")).toEqual([]);
  });
});

/** A pattern long enough that one comparison nearly fills the per-pair cap. */
const longPattern = (seed: string): string => `${seed}${"a*".repeat(495)}`;

describe("createShadowingRestrictionsTest with many long patterns", () => {
  it("stays bounded across the whole run rather than per pair", () => {
    // A hundred restrictions against a hundred allow rules is ten thousand
    // comparisons, each just under the cap one pair may cost. Without a budget
    // shared by the run, walking them all takes minutes; with one, the walks
    // stop and the remaining pairs answer the fail-closed way.
    const restrictions = Array.from({ length: 100 }, (_, index) =>
      bashRule(longPattern(`r${index}`), "ask"),
    );
    const shadowing = createShadowingRestrictionsTest(restrictions);

    const answers = Array.from({ length: 100 }, (_, index) => shadowing(longPattern(`a${index}`)));

    // The run ends inside the test timeout, and once the budget is gone every
    // allow rule is withheld rather than written.
    expect(answers.at(-1)?.length).toBe(restrictions.length);
  });
});

describe("createShadowingRestrictionsTest with many short patterns", () => {
  it("stays bounded on the number of pairs, not only on how long each walk is", () => {
    // Five hundred one-step restrictions against five hundred one-step allow
    // rules is a quarter of a million comparisons walking a single cell each —
    // a fraction of the run-wide cell budget however many of them there are, so
    // only a charge per pair can end this run.
    const restrictions = Array.from({ length: 500 }, () => bashRule("a", "ask"));
    const shadowing = createShadowingRestrictionsTest(restrictions);

    const answers = Array.from({ length: 500 }, () => shadowing("b"));

    // `b` is not `a`, so a compared pair withholds nothing...
    expect(answers[0]).toEqual([]);
    // ...and once the budget is gone every allow rule left is withheld instead,
    // without being compared at all — the fail-closed answer.
    expect(answers.at(-1)?.length).toBe(restrictions.length);
  });
});

describe("createShadowingRestrictionsTest with a bracket pattern", () => {
  it("matches an identical spelling a glob does not match against itself", () => {
    // `compileGlob` reads `[rf]` as a character class, so the compiled pattern
    // does not match its own text. Comparing the strings keeps a bracket
    // anywhere in the pattern from switching the whole check off.
    const shadowing = createShadowingRestrictionsTest([bashRule("rm -[rf]*", "deny")]);

    expect(shadowing("rm -[rf]*").length).toBeGreaterThan(0);
    expect(shadowing("git status")).toEqual([]);
  });
});

describe("createShadowingRestrictionsTest with a normalizer", () => {
  it("reads a tool-language pattern through the normalizer", () => {
    // Stands in for Warp's regex-to-glob widening: without it, `.*` is a
    // literal dot beside a wildcard rather than the catch-all it really is.
    const shadowing = createShadowingRestrictionsTest([bashRule("rm", "ask")], {
      normalizePattern: (pattern) => pattern.replaceAll(".*", "*"),
    });

    expect(shadowing(".*").length).toBeGreaterThan(0);
    expect(shadowing("git status")).toEqual([]);
  });

  it("leaves an all-tools pattern alone, since it is a glob already", () => {
    // Under `*` the pattern is canonical, so its `.` is the character it looks
    // like. Widening it as if it were written in the tool's own language would
    // shadow `rm x` as well, which the author never restricted.
    const shadowing = createShadowingRestrictionsTest([allToolsRule("rm .*", "deny")], {
      normalizePattern: (pattern) => pattern.replaceAll(".*", "*"),
    });

    expect(shadowing("rm x")).toEqual([]);
    expect(shadowing("rm .y").length).toBeGreaterThan(0);
  });
});

describe("partitionCommandRules", () => {
  it("splits allow and deny and writes no list for ask", () => {
    const { allow, deny, shadowedAllowPatterns, unwrittenDenyPatterns } = partitionCommandRules({
      rules: [bashRule("git *", "allow"), bashRule("npm *", "ask"), bashRule("rm -rf *", "deny")],
      writesAllToolsDeny: true,
    });

    expect(allow).toEqual(["git *"]);
    expect(deny).toEqual(["rm -rf *"]);
    expect(shadowedAllowPatterns).toEqual([]);
    expect(unwrittenDenyPatterns).toEqual([]);
  });

  it("withholds an allow that another rule asks about", () => {
    // `deny > ask > allow`: auto-approving a command the file also asks about
    // would answer the prompt the author wanted.
    const { allow, shadowedAllowPatterns } = partitionCommandRules({
      rules: [
        allToolsRule("npm *", "ask"),
        bashRule("npm publish", "allow"),
        bashRule("git *", "allow"),
      ],
      writesAllToolsDeny: true,
    });

    expect(allow).toEqual(["git *"]);
    expect(shadowedAllowPatterns).toEqual(["npm publish"]);
  });

  it("withholds every allow a catch-all ask covers", () => {
    const { allow, shadowedAllowPatterns } = partitionCommandRules({
      rules: [allToolsRule("*", "ask"), bashRule("git *", "allow")],
      writesAllToolsDeny: true,
    });

    expect(allow).toEqual([]);
    expect(shadowedAllowPatterns).toEqual(["git *"]);
  });

  it("keeps an allow that a written bash deny names, because the denylist outranks it", () => {
    const { allow, deny, shadowedAllowPatterns } = partitionCommandRules({
      rules: [bashRule("rm *", "deny"), bashRule("rm *", "allow")],
      writesAllToolsDeny: true,
    });

    expect(allow).toEqual(["rm *"]);
    expect(deny).toEqual(["rm *"]);
    expect(shadowedAllowPatterns).toEqual([]);
  });

  it("writes an all-tools deny and withholds the allow it covers all the same", () => {
    // A pattern under `*` need not name a command, so the denylist entry alone
    // cannot be trusted to enforce it — see the `secrets/**` case below.
    const { allow, deny, shadowedAllowPatterns } = partitionCommandRules({
      rules: [allToolsRule("rm *", "deny"), bashRule("rm *", "allow"), bashRule("git *", "allow")],
      writesAllToolsDeny: true,
    });

    expect(allow).toEqual(["git *"]);
    expect(deny).toEqual(["rm *"]);
    expect(shadowedAllowPatterns).toEqual(["rm *"]);
  });

  it("withholds a catch-all allow that an all-tools deny of a path covers", () => {
    // `secrets/**` in a command denylist matches no command at all, so writing
    // it beside an allowed `*` would auto-approve every command the author was
    // trying to keep away from those files.
    const { allow, deny, shadowedAllowPatterns } = partitionCommandRules({
      rules: [allToolsRule("secrets/**", "deny"), bashRule("*", "allow")],
      writesAllToolsDeny: true,
    });

    expect(allow).toEqual([]);
    expect(deny).toEqual(["secrets/**"]);
    expect(shadowedAllowPatterns).toEqual(["*"]);
  });

  it("withholds instead of writing when the denylist cannot carry an all-tools pattern", () => {
    // Warp: a denylist entry replaces the tool's built-in default list, so a
    // pattern that may not even name a command must not be written there.
    const { allow, deny, shadowedAllowPatterns, unwrittenDenyPatterns } = partitionCommandRules({
      rules: [
        allToolsRule("rm *", "deny"),
        allToolsRule("secrets/**", "deny"),
        bashRule("rm *", "allow"),
        bashRule("git *", "allow"),
      ],
      writesAllToolsDeny: false,
    });

    expect(deny).toEqual([]);
    expect(allow).toEqual(["git *"]);
    expect(shadowedAllowPatterns).toEqual(["rm *"]);
    expect(unwrittenDenyPatterns).toEqual(["rm *", "secrets/**"]);
  });

  it("still writes the bash category's own deny rules when all-tools ones cannot be written", () => {
    const { deny, unwrittenDenyPatterns } = partitionCommandRules({
      rules: [bashRule("rm -rf .*", "deny"), allToolsRule("secrets/**", "deny")],
      writesAllToolsDeny: false,
    });

    expect(deny).toEqual(["rm -rf .*"]);
    expect(unwrittenDenyPatterns).toEqual(["secrets/**"]);
  });
});

const warnedBy = (
  overrides: Partial<Parameters<typeof warnAboutUnwrittenCommandRules>[0]>,
): string[] => {
  const logger = createMockLogger();
  warnAboutUnwrittenCommandRules({
    toolLabel: "Warp",
    surfaceLabel: "commandAllowlist/commandDenylist",
    foreignRestrictingCategories: [],
    shadowedAllowPatterns: [],
    logger,
    ...overrides,
  });
  return logger.warn.mock.calls.map(([message]) => String(message));
};

describe("collectUnenforcedAllToolsPatterns", () => {
  it("names an all-tools deny that had allow rules to cover and covered none", () => {
    expect(
      collectUnenforcedAllToolsPatterns({
        rules: [bashRule("git *", "allow"), allToolsRule("secrets/**", "deny")],
        allToolsPatterns: ["secrets/**"],
        withholdingPatterns: new Set(),
      }),
    ).toEqual(["secrets/**"]);
  });

  it("says nothing when the deny withheld an allow, since it does name a command", () => {
    expect(
      collectUnenforcedAllToolsPatterns({
        rules: [bashRule("git *", "allow"), allToolsRule("git push *", "deny")],
        allToolsPatterns: ["git push *"],
        withholdingPatterns: new Set(["git push *"]),
      }),
    ).toEqual([]);
  });

  it("says nothing when the config has no allow rules to withhold", () => {
    // With nothing to cover, covering nothing says nothing about whether the
    // pattern names a command — the report would be a guess.
    expect(
      collectUnenforcedAllToolsPatterns({
        rules: [allToolsRule("secrets/**", "deny")],
        allToolsPatterns: ["secrets/**"],
        withholdingPatterns: new Set(),
      }),
    ).toEqual([]);
  });

  it("says nothing when the same pattern is written under 'bash' as well", () => {
    // The author already spelled it as a command, so the advice the warning
    // would give is one they have followed.
    expect(
      collectUnenforcedAllToolsPatterns({
        rules: [
          bashRule("git *", "allow"),
          bashRule("secrets/**", "deny"),
          allToolsRule("secrets/**", "deny"),
        ],
        allToolsPatterns: ["secrets/**"],
        withholdingPatterns: new Set(),
      }),
    ).toEqual([]);
  });

  it("names an all-tools ask on the same terms as a deny", () => {
    // Withholding is the only way a `*` ask restricts these tools, so one that
    // withheld nothing raises the same question a deny does.
    expect(
      collectUnenforcedAllToolsPatterns({
        rules: [bashRule("git *", "allow"), allToolsRule("secrets/**", "ask")],
        allToolsPatterns: ["secrets/**"],
        withholdingPatterns: new Set(),
      }),
    ).toEqual(["secrets/**"]);
  });
});

describe("warnAboutUnwrittenCommandRules", () => {
  it("says nothing when every rule was written", () => {
    expect(warnedBy({})).toEqual([]);
  });

  it("names each category whose restricting rules the command lists cannot carry", () => {
    // A foreign `ask` restricts as surely as a foreign `deny`, so both are
    // named — reporting only the denies would drop an ask in silence.
    const warnings = warnedBy({ foreignRestrictingCategories: ["write", "webfetch"] });

    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("'write' deny and ask rules cannot be represented");
    expect(warnings[1]).toContain("'webfetch' deny and ask rules cannot be represented");
  });

  it("gives the tool's own reason for a deny it could not write", () => {
    const warnings = warnedBy({
      unwrittenDenyPatterns: ["secrets/**"],
      unwrittenDenyReason: "its denylist replaces the built-in one.",
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("secrets/**");
    expect(warnings[0]).toContain("its denylist replaces the built-in one.");
  });

  it("reports the all-tools allow rules it read past", () => {
    expect(warnedBy({ ignoredAllToolsAllowPatterns: ["git *"] })).toEqual([
      expect.stringContaining("deny and ask rules only"),
    ]);
  });

  it("reports an all-tools ask that withheld nothing, in the words the deny gets", () => {
    expect(warnedBy({ unenforcedAllToolsAskPatterns: ["secrets/**"] })).toEqual([
      expect.stringContaining("need not name a command"),
    ]);
  });

  it("reports the allow rules a restriction withheld", () => {
    expect(warnedBy({ shadowedAllowPatterns: ["git *"] })).toEqual([
      expect.stringContaining("was not given the allow rule(s) for git *"),
    ]);
  });
});

describe("bashRulesHonoringAllTools", () => {
  it("withholds a bash allow that an all-tools deny covers", () => {
    expect(
      bashRulesHonoringAllTools({
        "*": { "rm *": "deny" },
        bash: { "rm *": "allow", "git *": "allow" },
      }),
    ).toEqual({ "git *": "allow", "rm *": "deny" });
  });

  it("lets an all-tools catch-all deny override a bash ask on the same pattern", () => {
    expect(
      bashRulesHonoringAllTools({
        "*": { "*": "deny" },
        bash: { "*": "ask" },
      }),
    ).toEqual({ "*": "deny" });
  });

  it("copies an all-tools ask into bash when the pattern has no bash entry", () => {
    // Without this, an all-tools `ask` that names a command not otherwise
    // mentioned under `bash` would vanish from the resolved category entirely
    // rather than falling back to a tier that still prompts.
    expect(
      bashRulesHonoringAllTools({
        "*": { "rm *": "ask" },
        bash: { "git *": "allow" },
      }),
    ).toEqual({ "git *": "allow", "rm *": "ask" });
  });

  it("does not downgrade an existing bash deny to ask", () => {
    expect(
      bashRulesHonoringAllTools({
        "*": { "rm *": "ask" },
        bash: { "rm *": "deny" },
      }),
    ).toEqual({ "rm *": "deny" });
  });

  it("lets an all-tools deny override a bash ask on the same pattern", () => {
    expect(
      bashRulesHonoringAllTools({
        "*": { "rm -rf *": "deny" },
        bash: { "rm -rf *": "ask", "git *": "ask" },
      }),
    ).toEqual({ "rm -rf *": "deny", "git *": "ask" });
  });

  it("keeps an existing bash ask when the all-tools rule only asks for the same pattern", () => {
    expect(
      bashRulesHonoringAllTools({
        "*": { "rm *": "ask" },
        bash: { "rm *": "ask" },
      }),
    ).toEqual({ "rm *": "ask" });
  });

  it("copies an all-tools ask in as a deny under a bash catch-all deny", () => {
    // A tool that applies the last matching pattern would otherwise prompt
    // for `cat .env`, which the bash catch-all denies.
    expect(
      bashRulesHonoringAllTools({
        "*": { "*.env": "ask" },
        bash: { "*": "deny", "git *": "ask" },
      }),
    ).toEqual({ "*": "deny", "git *": "ask", "*.env": "deny" });
    expect(
      bashRulesHonoringAllTools({
        "*": { "*.env": "ask", "*": "deny" },
        bash: { "git status": "ask" },
      }),
    ).toEqual({ "git status": "ask", "*.env": "deny", "*": "deny" });
  });

  it("does not let an all-tools prototype-pollution pattern touch Object.prototype", () => {
    const permission = JSON.parse(
      '{"*":{"__proto__":"deny","constructor":"deny"},"bash":{"git *":"allow"}}',
    );

    const bash = bashRulesHonoringAllTools(permission);

    expect(bash).toEqual({ "git *": "allow" });
    expect(Object.prototype).not.toHaveProperty("deny");
    expect(({} as Record<string, unknown>).deny).toBeUndefined();
  });
});

describe("honorAllToolsOnBash", () => {
  it("does not invent a bash category when none was stated", () => {
    const permission = { "*": { "rm *": "deny" as const } };
    expect(honorAllToolsOnBash(permission)).toBe(permission);
  });

  it("copies an override `*` key's stricter catch-all in place of the shared one", () => {
    const permission = {
      "*": { "*": "ask" as const, "*.env": "ask" as const },
      bash: { "git *": "allow" as const },
    };

    expect(honorAllToolsOnBash(permission, { allToolsOverride: "deny" })).toEqual({
      ...permission,
      bash: { "*": "deny", "*.env": "deny" },
    });
    expect(honorAllToolsOnBash(permission, { allToolsOverride: { "*": "allow" } })).toEqual({
      ...permission,
      bash: { "*": "ask", "*.env": "ask" },
    });
    // Without a shared catch-all nothing is copied, so bash keeps overriding the override's.
    expect(
      honorAllToolsOnBash({ bash: { "git *": "allow" } }, { allToolsOverride: "deny" }),
    ).toEqual({ bash: { "git *": "allow" } });
  });
});

describe("resolveShellCommandLists", () => {
  it("keeps non-command allows out of the allowlist", () => {
    const { allow } = resolveShellCommandLists({
      permission: {
        read: { "secrets/**": "allow" },
        bash: { "git *": "allow" },
      },
      writesAllToolsDeny: false,
      toolLabel: "Hermes Agent",
      surfaceLabel: "command_allowlist",
    });

    expect(allow).toEqual(["git *"]);
  });

  it("reports a foreign deny it cannot write", () => {
    const logger = createMockLogger();
    resolveShellCommandLists({
      permission: { read: { ".env": "deny" }, bash: { "git *": "allow" } },
      writesAllToolsDeny: false,
      toolLabel: "Hermes Agent",
      surfaceLabel: "command_allowlist",
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("read"));
  });
});

describe("withLegacyPrefixRestrictions", () => {
  it("should add the space spelling of a trailing :* deny or ask, and leave an allow alone", () => {
    expect(
      Object.entries(
        withLegacyPrefixRestrictions({
          "*": "allow",
          "rm:*": "deny",
          "git push:*": "ask",
          "ls:*": "allow",
          "curl *": "deny",
          ":*": "deny",
        }),
      ),
    ).toEqual([
      ["*", "allow"],
      ["rm:*", "deny"],
      ["rm *", "deny"],
      ["git push:*", "ask"],
      ["git push *", "ask"],
      ["ls:*", "allow"],
      ["curl *", "deny"],
      [":*", "deny"],
    ]);
  });

  it("should keep the stricter rule for a pattern, whichever is written first", () => {
    expect(
      Object.entries(withLegacyPrefixRestrictions({ "rm *": "allow", "rm:*": "deny" })),
    ).toEqual([
      ["rm:*", "deny"],
      ["rm *", "deny"],
    ]);
    expect(
      Object.entries(withLegacyPrefixRestrictions({ "rm:*": "deny", "rm *": "allow" })),
    ).toEqual([
      ["rm:*", "deny"],
      ["rm *", "deny"],
    ]);
    expect(withLegacyPrefixRestrictions({ "rm *": "deny", "rm:*": "ask" })).toEqual({
      "rm *": "deny",
      "rm:*": "ask",
    });
  });

  it("can also write the bare prefix for a trailing :* deny when requested", () => {
    expect(
      Object.entries(
        withLegacyPrefixRestrictions(
          {
            "git push:*": "deny",
            "git push": "allow",
            "rm:*": "ask",
            "ls:*": "allow",
            ":*": "deny",
          },
          { includeBarePrefix: true },
        ),
      ),
    ).toEqual([
      ["git push:*", "deny"],
      ["git push *", "deny"],
      ["git push", "deny"],
      ["rm:*", "ask"],
      ["rm *", "ask"],
      ["ls:*", "allow"],
      [":*", "deny"],
    ]);

    expect(
      Object.entries(
        withLegacyPrefixRestrictions(
          { "git push": "allow", "git push:*": "deny" },
          { includeBarePrefix: true },
        ),
      ),
    ).toEqual([
      ["git push:*", "deny"],
      ["git push *", "deny"],
      ["git push", "deny"],
    ]);
  });
});

describe("createShadowingRestrictionsTest with trailing :*", () => {
  it("matches both the bare command and arguments for an all-tools :* restriction", () => {
    const shadowing = createShadowingRestrictionsTest([allToolsRule("git push:*", "deny")]);
    expect(shadowing("git push")).toEqual(["git push:*"]);
    expect(shadowing("git push origin")).toEqual(["git push:*"]);
    expect(shadowing("git status")).toEqual([]);
  });

  it("reads the colon literally where the patterns are not commands", () => {
    const shadowingOf = (pattern: string, fromAllToolsCategory = false) =>
      createShadowingRestrictionsTest([{ pattern, fromAllToolsCategory }], {
        comparesCommands: false,
      });
    expect(shadowingOf("github:*")("github-enterprise:*")).toEqual([]);
    expect(shadowingOf("github:*")("github:list_issues")).toEqual(["github:*"]);
    expect(shadowingOf("http://localhost:*")("http://localhost.example.com/x")).toEqual([]);
    // An all-tools rule may name a command.
    expect(shadowingOf("git push:*", true)("git push")).toEqual(["git push:*"]);
  });

  it("does not take the drive of a Windows path for a command prefix", () => {
    const shadowing = createShadowingRestrictionsTest([allToolsRule("C:/**", "deny")]);
    expect(shadowing("C:/x")).toEqual(["C:/**"]);
    expect(shadowing("Cargo build")).toEqual([]);
  });
});

describe("mayCompareCommands", () => {
  it.each([
    "bash",
    "shell",
    "Shell",
    "git_bash",
    "powershell",
    "*",
    "read*",
    "mcp__sh__run",
    "anything_else",
  ])("counts %s as commands", (category) => {
    expect(mayCompareCommands(category)).toBe(true);
    expect(mayCompareCommands("read", category)).toBe(true);
  });

  it.each(["mcp", "webfetch", "WebFetch", "web_fetch", "read_file", "edit", "grep"])(
    "knows %s holds no commands",
    (category) => {
      expect(mayCompareCommands(category)).toBe(false);
    },
  );
});
