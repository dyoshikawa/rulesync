import { describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { withWarnOnceScope } from "../utils/warned-once.js";
import {
  DEPRECATED_TOOL_TARGET_ALIASES,
  isDeprecatedToolTargetAlias,
  resolveToolTargetAlias,
  resolveToolTargetAliasesInBlocks,
  resolveToolTargetAliasesInKeys,
  resolveToolTargetAliasesInList,
} from "./tool-target-aliases.js";
import { ALL_TOOL_TARGETS } from "./tool-targets.js";

describe("tool target aliases", () => {
  it("maps every alias to an existing target that is not itself an alias", () => {
    for (const [alias, replacement] of Object.entries(DEPRECATED_TOOL_TARGET_ALIASES)) {
      expect(ALL_TOOL_TARGETS).toContain(replacement);
      expect(ALL_TOOL_TARGETS).not.toContain(alias);
    }
  });

  it("recognizes grokcli as a deprecated alias of grokbuild", () => {
    expect(isDeprecatedToolTargetAlias("grokcli")).toBe(true);
    expect(isDeprecatedToolTargetAlias("grokbuild")).toBe(false);
    expect(isDeprecatedToolTargetAlias("toString")).toBe(false);
  });

  describe("resolveToolTargetAlias", () => {
    it("rewrites an alias and warns once", async () => {
      const logger = createMockLogger();
      await withWarnOnceScope(async () => {
        expect(resolveToolTargetAlias({ name: "grokcli", logger })).toBe("grokbuild");
        expect(resolveToolTargetAlias({ name: "grokcli", logger })).toBe("grokbuild");
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(vi.mocked(logger.warn).mock.calls[0]?.[0]).toContain(
        "The 'grokcli' target is deprecated",
      );
    });

    it("does not spend the warning on a silent logger", async () => {
      const silent = { ...createMockLogger(), silent: true, reportsWhileSilent: false };
      const reporting = createMockLogger();
      await withWarnOnceScope(async () => {
        resolveToolTargetAlias({ name: "grokcli", logger: silent });
        resolveToolTargetAlias({ name: "grokcli", logger: reporting });
      });
      expect(silent.warn).not.toHaveBeenCalled();
      expect(reporting.warn).toHaveBeenCalledTimes(1);
    });

    it("leaves a current target name unchanged without warning", () => {
      const logger = createMockLogger();
      expect(resolveToolTargetAlias({ name: "claudecode", logger })).toBe("claudecode");
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("resolveToolTargetAliasesInList", () => {
    it("rewrites aliases and drops the duplicates they create", async () => {
      const logger = createMockLogger();
      await withWarnOnceScope(async () => {
        expect(
          resolveToolTargetAliasesInList({
            names: ["cursor", "grokcli", "grokbuild"],
            logger,
          }),
        ).toEqual(["cursor", "grokbuild"]);
      });
    });

    it("returns a copy of a list without aliases", () => {
      const names = ["cursor", "*"];
      const result = resolveToolTargetAliasesInList({ names });
      expect(result).toEqual(names);
      expect(result).not.toBe(names);
    });
  });

  describe("resolveToolTargetAliasesInKeys", () => {
    it("renames an alias key", async () => {
      const logger = createMockLogger();
      await withWarnOnceScope(async () => {
        expect(
          resolveToolTargetAliasesInKeys({
            record: { cursor: 1, grokcli: 2 },
            label: "'targets'",
            logger,
          }),
        ).toEqual({ cursor: 1, grokbuild: 2 });
      });
    });

    it("drops an own __proto__ key instead of replacing the result's prototype", async () => {
      const record = JSON.parse('{"grokcli": 1, "__proto__": {"polluted": true}}') as Record<
        string,
        unknown
      >;
      await withWarnOnceScope(async () => {
        const result = resolveToolTargetAliasesInKeys({ record, label: "x" });
        expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
        expect(result).toEqual({ grokbuild: 1 });
      });
    });

    it("keeps the replacement's value when both keys are present", async () => {
      const logger = createMockLogger();
      await withWarnOnceScope(async () => {
        expect(
          resolveToolTargetAliasesInKeys({
            record: { grokcli: "old", grokbuild: "new" },
            label: "mcp.jsonc",
            logger,
          }),
        ).toEqual({ grokbuild: "new" });
      });
      expect(logger.warn).toHaveBeenCalledWith(
        "Both 'grokcli' and 'grokbuild' are set in mcp.jsonc; the deprecated 'grokcli' entry is ignored.",
      );
    });
  });

  describe("resolveToolTargetAliasesInBlocks", () => {
    it("renames an alias block in a parsed object", async () => {
      await withWarnOnceScope(async () => {
        expect(
          resolveToolTargetAliasesInBlocks({
            value: { mcpServers: {}, grokcli: { mcpServers: { a: { command: "a" } } } },
            label: "mcp.jsonc",
          }),
        ).toEqual({ mcpServers: {}, grokbuild: { mcpServers: { a: { command: "a" } } } });
      });
    });

    it("returns non-object values unchanged", () => {
      const array = ["grokcli"];
      expect(resolveToolTargetAliasesInBlocks({ value: array, label: "x" })).toBe(array);
      expect(resolveToolTargetAliasesInBlocks({ value: null, label: "x" })).toBeNull();
      expect(resolveToolTargetAliasesInBlocks({ value: "grokcli", label: "x" })).toBe("grokcli");
    });
  });
});
