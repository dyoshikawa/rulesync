import { splitBraceAwareList } from "../../utils/brace-aware-list.js";
import * as v from "../../utils/valibot.js";

/**
 * Frontmatter schema shared by the rule formats that activate a rule through a
 * `trigger` field (Antigravity and Devin). The `trigger` field accepts exactly
 * the four documented activation modes, but the schema stays loose (and accepts
 * any string) for forward compatibility.
 */
export const TriggerRuleFrontmatterSchema = v.looseObject({
  trigger: v.optional(
    v.union([
      v.literal("always_on"),
      v.literal("glob"),
      v.literal("manual"),
      v.literal("model_decision"),
      v.string(), // accepts any string for forward compatibility
    ]),
  ),
  globs: v.optional(v.string()),
  description: v.optional(v.string()),
});

export type TriggerRuleFrontmatter = v.InferOutput<typeof TriggerRuleFrontmatterSchema>;

// --- Helper Functions for Globs Conversion ---

/** Whether a rule with `trigger` takes its scope from `globs`. The other modes ignore the text. */
export function triggerReadsGlobs(trigger: string | undefined): boolean {
  return trigger !== "always_on" && trigger !== "manual" && trigger !== "model_decision";
}

/**
 * Converts a comma-separated globs string or array to an array of globs. A
 * comma inside a brace group (`*.{ts,tsx}`) belongs to its glob.
 * @param globs - Comma-separated globs string (e.g., "*.ts,*.js") or array of globs
 * @returns Array of glob patterns
 */
function parseGlobsString(globs: string | string[] | undefined): string[] {
  if (!globs) {
    return [];
  }
  if (Array.isArray(globs)) {
    return globs;
  }
  if (globs.trim() === "") {
    return [];
  }
  return splitBraceAwareList(globs);
}

/**
 * Converts an array of globs to a comma-separated string.
 * @param globs - Array of glob patterns
 * @returns Comma-separated globs string, or undefined if empty
 */
function stringifyGlobs(globs: string[] | undefined): string | undefined {
  if (!globs || globs.length === 0) {
    return undefined;
  }
  return globs.join(",");
}

/**
 * The tool configuration as it may be stored in the RulesyncRule frontmatter
 * block of a trigger-based tool (`antigravity`, `devin`). May be undefined if no
 * tool-specific config was previously stored. `globs` may be stored as an array
 * there but is normalized to a comma-separated string for the tool's rule file.
 */
export type StoredTriggerRule =
  | (Omit<TriggerRuleFrontmatter, "globs"> & { globs?: string | string[] })
  | undefined;

/**
 * Normalizes a StoredTriggerRule value to TriggerRuleFrontmatter format by
 * converting globs from array to string if needed.
 */
function normalizeStoredTriggerRule(stored: StoredTriggerRule): TriggerRuleFrontmatter | undefined {
  if (!stored) {
    return undefined;
  }
  const { globs, ...rest } = stored;
  return {
    ...rest,
    globs: Array.isArray(globs) ? stringifyGlobs(globs) : globs,
  };
}

// --- Strategy Pattern for Frontmatter Conversion ---

/**
 * What a strategy exports back to the RulesyncRule frontmatter: the globs, the
 * description and the tool's own frontmatter under the tool's key.
 */
type TriggerRuleRulesyncData<K extends string> = {
  globs: string[];
  description?: string;
} & Record<K, Record<string, unknown>>;

/**
 * Strategy interface for handling different trigger types during conversion
 * between RulesyncRule and a trigger-based tool rule.
 *
 * Each strategy handles:
 * 1. Recognizing when it should be used (canHandle)
 * 2. Generating the tool frontmatter from Rulesync data (generateFrontmatter)
 * 3. Exporting the tool data back to Rulesync format (exportRulesyncData)
 */
export type TriggerStrategy<K extends string> = {
  canHandle(trigger: string | undefined): boolean;
  generateFrontmatter(
    normalized: TriggerRuleFrontmatter | undefined,
    rulesyncFrontmatter: { description?: string; globs?: string[] },
  ): TriggerRuleFrontmatter;
  exportRulesyncData(frontmatter: TriggerRuleFrontmatter): TriggerRuleRulesyncData<K>;
};

/**
 * Build the trigger strategies of a tool whose rulesync frontmatter block is
 * named `key`, in priority order.
 * CRITICAL: Order matters! Strategies are checked sequentially with Array.find():
 * 1. Specific trigger strategies (glob, manual, always_on, model_decision)
 * 2. unknownStrategy - matches ANY defined trigger (must come before inference)
 * 3. inferenceStrategy - matches undefined triggers (must be last)
 *
 * DO NOT reorder without understanding the matching logic.
 */
export function createTriggerStrategies<K extends string>(key: K): TriggerStrategy<K>[] {
  const toRulesyncData = ({
    globs,
    description,
    frontmatter,
  }: {
    globs: string[];
    description: string | undefined;
    frontmatter: Record<string, unknown>;
  }): TriggerRuleRulesyncData<K> =>
    ({ globs, description, [key]: frontmatter }) as TriggerRuleRulesyncData<K>;

  const globStrategy: TriggerStrategy<K> = {
    canHandle: (trigger) => trigger === "glob",
    generateFrontmatter: (normalized, rulesyncFrontmatter) => {
      const effectiveGlobsArray = normalized?.globs
        ? parseGlobsString(normalized.globs)
        : (rulesyncFrontmatter.globs ?? []);
      return {
        ...normalized,
        trigger: "glob",
        globs: stringifyGlobs(effectiveGlobsArray),
      };
    },
    exportRulesyncData: ({ description, ...frontmatter }) =>
      toRulesyncData({ globs: parseGlobsString(frontmatter.globs), description, frontmatter }),
  };

  const manualStrategy: TriggerStrategy<K> = {
    canHandle: (trigger) => trigger === "manual",
    generateFrontmatter: (normalized) => ({
      ...normalized,
      trigger: "manual",
    }),
    exportRulesyncData: ({ description, ...frontmatter }) =>
      toRulesyncData({ globs: [], description, frontmatter }),
  };

  const alwaysOnStrategy: TriggerStrategy<K> = {
    canHandle: (trigger) => trigger === "always_on",
    generateFrontmatter: (normalized) => ({
      ...normalized,
      trigger: "always_on",
    }),
    exportRulesyncData: ({ description, ...frontmatter }) =>
      toRulesyncData({ globs: ["**/*"], description, frontmatter }),
  };

  const modelDecisionStrategy: TriggerStrategy<K> = {
    canHandle: (trigger) => trigger === "model_decision",
    generateFrontmatter: (normalized, rulesyncFrontmatter) => ({
      ...normalized,
      trigger: "model_decision",
      description: rulesyncFrontmatter.description,
    }),
    exportRulesyncData: ({ description, ...frontmatter }) =>
      toRulesyncData({ globs: [], description, frontmatter }),
  };

  /**
   * Handles unknown/custom triggers by passing them through (relaxed schema).
   * This strategy matches ANY defined trigger that isn't handled by specific strategies.
   * IMPORTANT: Must come after specific strategies in the returned array.
   */
  const unknownStrategy: TriggerStrategy<K> = {
    canHandle: (trigger) => trigger !== undefined,
    generateFrontmatter: (normalized) => {
      const trigger = typeof normalized?.trigger === "string" ? normalized.trigger : "manual";
      return {
        ...normalized,
        trigger,
      };
    },
    exportRulesyncData: ({ description, ...frontmatter }) =>
      toRulesyncData({
        globs: frontmatter.globs ? parseGlobsString(frontmatter.globs) : ["**/*"],
        description,
        frontmatter,
      }),
  };

  /**
   * Fallback strategy when no specific trigger is stored in the tool config.
   * Infers the appropriate trigger based on glob patterns:
   * - Specific globs (not wildcards) → glob trigger
   * - No globs or wildcard globs → always_on trigger
   * IMPORTANT: Must be last in the returned array as it handles undefined triggers.
   */
  const inferenceStrategy: TriggerStrategy<K> = {
    canHandle: (trigger) => trigger === undefined,
    generateFrontmatter: (normalized, rulesyncFrontmatter) => {
      const effectiveGlobsArray = normalized?.globs
        ? parseGlobsString(normalized.globs)
        : (rulesyncFrontmatter.globs ?? []);
      if (
        effectiveGlobsArray.length > 0 &&
        !effectiveGlobsArray.includes("**/*") &&
        !effectiveGlobsArray.includes("*")
      ) {
        return {
          ...normalized,
          trigger: "glob",
          globs: stringifyGlobs(effectiveGlobsArray),
        };
      }
      return {
        ...normalized,
        trigger: "always_on",
      };
    },
    exportRulesyncData: ({ description, ...frontmatter }) =>
      toRulesyncData({
        globs: frontmatter.globs ? parseGlobsString(frontmatter.globs) : ["**/*"],
        description,
        frontmatter,
      }),
  };

  return [
    globStrategy,
    manualStrategy,
    alwaysOnStrategy,
    modelDecisionStrategy,
    unknownStrategy,
    inferenceStrategy,
  ];
}

/**
 * Generate a trigger-based tool rule's frontmatter from the tool block stored
 * in the RulesyncRule frontmatter, using the first strategy that handles the
 * stored trigger.
 */
export function toTriggerToolFrontmatter<K extends string>({
  strategies,
  stored,
  rulesyncFrontmatter,
}: {
  strategies: TriggerStrategy<K>[];
  stored: (NonNullable<StoredTriggerRule> & { trigger?: string }) | undefined;
  rulesyncFrontmatter: { description?: string; globs?: string[] };
}): TriggerRuleFrontmatter {
  const storedTrigger = stored?.trigger;
  const strategy = strategies.find((s) => s.canHandle(storedTrigger));
  if (!strategy) {
    throw new Error(`No strategy found for trigger: ${storedTrigger}`);
  }
  return strategy.generateFrontmatter(normalizeStoredTriggerRule(stored), rulesyncFrontmatter);
}

/**
 * Export a trigger-based tool rule's frontmatter back to RulesyncRule data.
 * The tool block under `key` carries `globs` as an array, as the RulesyncRule
 * schema expects.
 */
export function toTriggerRulesyncData<K extends string>({
  strategies,
  key,
  frontmatter,
}: {
  strategies: TriggerStrategy<K>[];
  key: K;
  frontmatter: TriggerRuleFrontmatter;
}): TriggerRuleRulesyncData<K> {
  const strategy = strategies.find((s) => s.canHandle(frontmatter.trigger));
  const rulesyncData = strategy
    ? strategy.exportRulesyncData(frontmatter)
    : ({ globs: [], [key]: frontmatter } as TriggerRuleRulesyncData<K>);
  return {
    ...rulesyncData,
    [key]: {
      ...rulesyncData[key],
      globs: frontmatter.globs ? parseGlobsString(frontmatter.globs) : undefined,
    },
  };
}
