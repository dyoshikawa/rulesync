import { describe, expect, it } from "vite-plus/test";

import * as v from "../utils/valibot.js";
import { PROCESSOR_REGISTRY } from "./processor-registry.js";
import {
  ALL_TOOL_TARGETS,
  ALL_TOOL_TARGETS_WITH_WILDCARD,
  isTargetedByTargets,
  RulesyncTargetsSchema,
  ToolTargetSchema,
  ToolTargetsSchema,
} from "./tool-targets.js";

describe("tool targets", () => {
  describe("ALL_TOOL_TARGETS", () => {
    it("should contain expected AI tool targets", () => {
      // Order follows the union of the per-feature tuples (rules tuple first,
      // then each feature's new targets appended in order — `agentsskills`,
      // unique to skills, therefore lands last).
      const expectedTargets = [
        "agentsmd",
        "aiassistant",
        "aiderdesk",
        "amp",
        "antigravity-cli",
        "antigravity-ide",
        "antigravity-plugin",
        "augmentcode",
        "augmentcode-legacy",
        "augmentcode-plugin",
        "bob",
        "claudecode",
        "claudecode-legacy",
        "cline",
        "codebuddy",
        "codebuff",
        "codewhale",
        "codexcli",
        "commandcode",
        "continue",
        "copilot",
        "copilotcli",
        "cortexcode",
        "crush",
        "cursor",
        "deepagents",
        "factorydroid",
        "freehand",
        "fx",
        "gajaecode",
        "goose",
        "grokbuild",
        "gitlabduo",
        "hermesagent",
        "jcode",
        "junie",
        "kilo",
        "kimchi",
        "kimi-code",
        "kimi-code-plugin",
        "kiro",
        "kiro-cli",
        "kiro-ide",
        "musecode",
        "maki",
        "mimocode",
        "omp",
        "opencode",
        "opencodev1",
        "openclaw",
        "openhands",
        "pi",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "replit",
        "roo",
        "rovo",
        "rovodev",
        "tabnine",
        "takt",
        "theia",
        "trae",
        "traecn",
        "vibe",
        "warp",
        "xum",
        "devin",
        "devin-plugin",
        "zcode",
        "zero",
        "zed",
        "zoocode",
        "dsh",
        "bb",
        "deepcode",
        "androidstudio",
        "lettacode",
        "claudecode-plugin",
        "codexcli-plugin",
        "commandcode-plugin",
        "copilotcli-plugin",
        "gitlabduo-plugin",
        "vibe-plugin",
        "warpcli",
        "warpfactory",
        "zcode-plugin",
        "openbitfun",
        "agentsskills",
      ];

      expect([...ALL_TOOL_TARGETS]).toEqual(expectedTargets);
      expect(ALL_TOOL_TARGETS).toHaveLength(expectedTargets.length);
    });

    it("should have unique values", () => {
      const uniqueTargets = [...new Set(ALL_TOOL_TARGETS)];
      expect(uniqueTargets).toHaveLength(ALL_TOOL_TARGETS.length);
    });

    it("should contain only string values", () => {
      ALL_TOOL_TARGETS.forEach((target) => {
        expect(typeof target).toBe("string");
        expect(target.length).toBeGreaterThan(0);
      });
    });
  });

  describe("ALL_TOOL_TARGETS_WITH_WILDCARD", () => {
    it("should include all regular targets plus wildcard", () => {
      expect(ALL_TOOL_TARGETS_WITH_WILDCARD).toEqual([...ALL_TOOL_TARGETS, "*"]);
      expect(ALL_TOOL_TARGETS_WITH_WILDCARD).toHaveLength(ALL_TOOL_TARGETS.length + 1);
    });

    it("should end with wildcard", () => {
      const lastItem = ALL_TOOL_TARGETS_WITH_WILDCARD[ALL_TOOL_TARGETS_WITH_WILDCARD.length - 1];
      expect(lastItem).toBe("*");
    });

    it("should maintain original target order", () => {
      for (let i = 0; i < ALL_TOOL_TARGETS.length; i++) {
        expect(ALL_TOOL_TARGETS_WITH_WILDCARD[i]).toBe(ALL_TOOL_TARGETS[i]);
      }
    });
  });

  describe("ToolTargetSchema", () => {
    it("should validate all defined tool targets", () => {
      for (const target of ALL_TOOL_TARGETS) {
        const result = v.parse(ToolTargetSchema, target);
        expect(result).toBe(target);
      }
    });

    it("should reject wildcard", () => {
      expect(() => v.parse(ToolTargetSchema, "*")).toThrow();
    });

    it("should reject invalid targets", () => {
      const invalidTargets = ["invalid-tool", "unknown", "", null, undefined, 123, [], {}];

      for (const target of invalidTargets) {
        expect(() => v.parse(ToolTargetSchema, target)).toThrow();
      }
    });

    it("should be case sensitive", () => {
      expect(() => v.parse(ToolTargetSchema, "CURSOR")).toThrow();
      expect(() => v.parse(ToolTargetSchema, "Cursor")).toThrow();
      expect(v.parse(ToolTargetSchema, "cursor")).toBe("cursor");
    });
  });

  describe("ToolTargetsSchema", () => {
    it("should validate array of valid targets", () => {
      const targets = ["cursor", "claudecode", "copilot"];
      const result = v.parse(ToolTargetsSchema, targets);
      expect(result).toEqual(targets);
    });

    it("should validate empty array", () => {
      const result = v.parse(ToolTargetsSchema, []);
      expect(result).toEqual([]);
    });

    it("should validate all targets", () => {
      const result = v.parse(ToolTargetsSchema, ALL_TOOL_TARGETS);
      expect(result).toEqual(ALL_TOOL_TARGETS);
    });

    it("should reject array with invalid targets", () => {
      const invalidArrays = [
        ["cursor", "invalid"],
        ["", "cursor"],
        [null, "cursor"],
        [123, "cursor"],
        ["cursor", "*"], // wildcard not allowed in ToolTargetsSchema
      ];

      for (const array of invalidArrays) {
        expect(() => v.parse(ToolTargetsSchema, array)).toThrow();
      }
    });

    it("should reject non-array values", () => {
      const invalidValues = ["cursor", null, undefined, {}, 123, true];

      for (const value of invalidValues) {
        expect(() => v.parse(ToolTargetsSchema, value)).toThrow();
      }
    });

    it("should preserve order", () => {
      const targets = ["roo", "cursor", "claudecode"];
      const result = v.parse(ToolTargetsSchema, targets);
      expect(result).toEqual(targets);
      expect(result[0]).toBe("roo");
      expect(result[1]).toBe("cursor");
      expect(result[2]).toBe("claudecode");
    });

    it("should allow duplicates", () => {
      const targets = ["cursor", "cursor", "claudecode"];
      const result = v.parse(ToolTargetsSchema, targets);
      expect(result).toEqual(targets);
      expect(result).toHaveLength(3);
    });
  });

  describe("RulesyncTargetsSchema", () => {
    it("should rewrite the deprecated grokcli alias to grokbuild", () => {
      expect(v.parse(RulesyncTargetsSchema, ["cursor", "grokcli"])).toEqual([
        "cursor",
        "grokbuild",
      ]);
      expect(v.parse(RulesyncTargetsSchema, ["grokcli", "grokbuild"])).toEqual(["grokbuild"]);
    });

    it("should not accept the deprecated grokcli alias as a ToolTarget", () => {
      expect(v.safeParse(ToolTargetSchema, "grokcli").success).toBe(false);
    });

    it("should validate array with wildcard", () => {
      const targets = ["cursor", "claudecode", "*"];
      const result = v.parse(RulesyncTargetsSchema, targets);
      expect(result).toEqual(targets);
    });

    it("should validate all targets with wildcard", () => {
      const result = v.parse(RulesyncTargetsSchema, ALL_TOOL_TARGETS_WITH_WILDCARD);
      expect(result).toEqual(ALL_TOOL_TARGETS_WITH_WILDCARD);
    });

    it("should validate only wildcard", () => {
      const result = v.parse(RulesyncTargetsSchema, ["*"]);
      expect(result).toEqual(["*"]);
    });

    it("should validate without wildcard", () => {
      const targets = ["cursor", "claudecode"];
      const result = v.parse(RulesyncTargetsSchema, targets);
      expect(result).toEqual(targets);
    });

    it("should reject invalid targets including wildcard context", () => {
      const invalidArrays = [
        ["cursor", "invalid"],
        ["*", "invalid"],
        ["", "*"],
        [null, "*"],
      ];

      for (const array of invalidArrays) {
        expect(() => v.parse(RulesyncTargetsSchema, array)).toThrow();
      }
    });

    it("should handle mixed valid targets and wildcard", () => {
      const mixedTargets = ["*", "cursor", "claudecode", "copilot", "*"];

      const result = v.parse(RulesyncTargetsSchema, mixedTargets);
      expect(result).toEqual(mixedTargets);
    });
  });

  describe("schema relationship consistency", () => {
    it("should have ToolTargetSchema as subset of RulesyncTargetsSchema", () => {
      // Every valid ToolTarget should be valid in RulesyncTargets
      for (const target of ALL_TOOL_TARGETS) {
        expect(() => v.parse(ToolTargetSchema, target)).not.toThrow();
        expect(() => v.parse(RulesyncTargetsSchema, [target])).not.toThrow();
      }
    });

    it("should have RulesyncTargetsSchema accept wildcard but not ToolTargetSchema", () => {
      expect(() => v.parse(ToolTargetSchema, "*")).toThrow();
      expect(() => v.parse(RulesyncTargetsSchema, ["*"])).not.toThrow();
    });

    it("should validate ToolTargetsSchema as valid RulesyncTargetsSchema", () => {
      const validToolTargets = ["cursor", "claudecode"];

      // Should be valid for both schemas
      expect(() => v.parse(ToolTargetsSchema, validToolTargets)).not.toThrow();
      expect(() => v.parse(RulesyncTargetsSchema, validToolTargets)).not.toThrow();
    });
  });

  describe("processor tool target consistency", () => {
    const allTargetSet = new Set<string>(ALL_TOOL_TARGETS);

    // Derived from the central PROCESSOR_REGISTRY, so a ninth feature added there
    // is automatically covered by these checks — no hand-maintained list to drift.
    const processors = PROCESSOR_REGISTRY.map((entry) => ({
      name: entry.feature,
      schema: entry.schema,
      factory: entry.factory,
    }));

    for (const { name, schema } of processors) {
      // Direction asserted: every target a processor declares must exist in
      // ALL_TOOL_TARGETS (catches a typo'd or stale target inside a processor).
      // The reverse (every ALL_TOOL_TARGETS entry must appear in every processor)
      // is intentionally NOT asserted, because not every tool supports every
      // feature. Adding a tool to ALL_TOOL_TARGETS without wiring it into a given
      // processor is therefore legitimate and is not caught here by design.
      it(`${name}: all tool targets must be a subset of ALL_TOOL_TARGETS`, () => {
        const unknownTargets = schema.options.filter((target: string) => !allTargetSet.has(target));
        expect(unknownTargets).toEqual([]);
      });
    }

    // Stronger, bidirectional guarantee: a processor's schema enum must set-equal
    // the keys of its factory Map. This catches drift in either direction within a
    // single processor (a target in the schema but missing a factory, or a factory
    // for a target the schema rejects). Applied to every processor, not just rules.
    for (const { name, schema, factory } of processors) {
      it(`${name}: schema options must match factory map keys`, () => {
        const schemaTargets = [...schema.options].toSorted();
        const factoryTargets = [...factory.keys()].toSorted();
        expect(schemaTargets).toEqual(factoryTargets);
      });
    }

    // ALL_TOOL_TARGETS is derived from the feature tuples; this asserts those
    // tuples agree with the factory-map keys, so a tool present in a factory but
    // missing from its tuple (or vice versa) fails the build.
    it("ALL_TOOL_TARGETS equals the union of all processor factory keys", () => {
      const union = new Set<string>();
      for (const { factory } of processors) {
        for (const target of factory.keys()) union.add(target);
      }
      expect([...union].toSorted()).toEqual([...ALL_TOOL_TARGETS].toSorted());
    });
  });
});

describe("isTargetedByTargets", () => {
  it("selects every tool when targets is missing", () => {
    expect(isTargetedByTargets({ targets: undefined, toolTarget: "cursor" })).toBe(true);
  });

  it("selects every tool for a wildcard entry", () => {
    expect(isTargetedByTargets({ targets: ["*"], toolTarget: "cursor" })).toBe(true);
  });

  it("selects only the listed tools", () => {
    expect(isTargetedByTargets({ targets: ["claudecode", "cursor"], toolTarget: "cursor" })).toBe(
      true,
    );
    expect(isTargetedByTargets({ targets: ["claudecode"], toolTarget: "cursor" })).toBe(false);
    expect(isTargetedByTargets({ targets: [], toolTarget: "cursor" })).toBe(false);
  });
});
