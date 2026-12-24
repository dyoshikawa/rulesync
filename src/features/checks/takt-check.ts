import { join } from "node:path";

import { RULESYNC_CHECKS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import {
  TAKT_CONFIG_FILE_NAME,
  TAKT_DIR,
  TAKT_WORKFLOW_OVERRIDES_KEY,
} from "../../constants/takt-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  TAKT_CONFIG_SHARED_FILE_KEY,
} from "../shared/shared-config-gateway.js";
import { checkStem, parseCheckOverride, slugifyCheckName, uniqueCheckName } from "./check-slug.js";
import { RulesyncCheck } from "./rulesync-check.js";
import { SingleFileToolCheck } from "./single-file-tool-check.js";
import {
  dumpMachineCheckDefinition,
  isOwnMachineCheckId,
  machineCheckNameOf,
  machineCheckNamespace,
  machineCheckRelativeFilePath,
  ownedDefinitionNamespaceOf,
  parseMachineCheckDefinition,
  TAKT_MACHINE_CHECK_ENFORCEMENTS,
  TAKT_MACHINE_CHECK_ON_EXHAUSTED,
  TAKT_MAX_TIMEOUT_MS,
  TaktMachineCheckApplicabilitySchema,
  TaktMachineCheckDefinition,
  type TaktMachineCheckDefinitionData,
  type TaktMachineCheckEnforcement,
} from "./takt-machine-check.js";
import {
  type ToolCheckForDeletionParams,
  type ToolCheckFromFileParams,
  type ToolCheckFromRulesyncChecksParams,
  type ToolCheckSettablePaths,
} from "./tool-check.js";

const TAKT_GATE_RUN_AT_BEFORE_REPORT = "before_report";

/**
 * The `type: command` gate shape Takt accepts inside `quality_gates`. Mirrors
 * upstream's `CommandQualityGateInputSchema`, which is `.strict()` — an unknown
 * key there fails Takt's own config load, so only these fields are read out of
 * the block and written into the gate.
 *
 * @see https://github.com/nrslib/takt/blob/main/src/core/models/schema-base.ts
 */
const TaktCommandGateSchema = v.object({
  command: v.pipe(v.string(), v.minLength(1)),
  name: v.optional(v.pipe(v.string(), v.minLength(1))),
  cwd: v.optional(v.pipe(v.string(), v.minLength(1))),
  // Takt caps timeouts at the Node.js timer limit and refuses the file past it.
  timeout_ms: v.optional(
    v.pipe(v.number(), v.gtValue(0), v.safeInteger(), v.maxValue(TAKT_MAX_TIMEOUT_MS)),
  ),
  /**
   * Takt 0.78.0+: run the gate after the work phase and before report
   * generation and rule judgment, so a failure buys the step another work
   * attempt instead of a report. Omitted, the gate runs after rule resolution.
   */
  run_at: v.optional(v.literal(TAKT_GATE_RUN_AT_BEFORE_REPORT)),
  /** Completion checks the agent may leave to the gate (`before_report` only). */
  covers: v.optional(v.array(v.pipe(v.string(), v.trim(), v.minLength(1)))),
  /** Added to the gate's initial notice and failure diagnostic (`before_report` only). */
  guidance: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
});

type TaktCommandGate = v.InferOutput<typeof TaktCommandGateSchema>;

/**
 * Takt refines `covers` and `guidance` to require `run_at: before_report`, and a
 * failed refinement fails the whole config load — so a gate breaking that rule
 * must never be written, nor imported into a check that would write it back.
 */
function hasBeforeReportOnlyFieldsWithoutRunAt(gate: Partial<TaktCommandGate>): boolean {
  return (
    gate.run_at !== TAKT_GATE_RUN_AT_BEFORE_REPORT &&
    (gate.covers !== undefined || gate.guidance !== undefined)
  );
}

/**
 * The `takt` block of a check's frontmatter. Everything here is optional: a
 * check with no block at all becomes a plain string gate.
 */
const TaktCheckOverrideSchema = v.looseObject({
  ...TaktCommandGateSchema.entries,
  command: v.optional(v.pipe(v.string(), v.minLength(1))),
  /** Workflow step names this gate applies to; omitted means every step. */
  steps: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  /** Persona names this gate applies to; omitted means every persona. */
  personas: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  /** Block-level: run gates only on steps that may edit files. */
  quality_gates_edit_only: v.optional(v.boolean()),
  /**
   * Takt 0.80.0+: write the `command` as an external machine check — a
   * definition under `.takt/checks/` bound in `workflow_overrides.machine_checks`
   * — rather than as a legacy `type: command` quality gate.
   */
  machine_check: v.optional(v.boolean()),
  /** Machine checks: `required` retries and blocks on failure; `advisory` only reports. */
  enforcement: v.optional(v.picklist(TAKT_MACHINE_CHECK_ENFORCEMENTS)),
  /** Machine checks: the FAIL count at which a required check stops retrying. */
  max_attempts: v.optional(v.pipe(v.number(), v.gtValue(0), v.safeInteger())),
  /** Machine checks: what a required check does once `max_attempts` is reached. */
  on_exhausted: v.optional(v.picklist(TAKT_MACHINE_CHECK_ON_EXHAUSTED)),
  /** Machine checks: when the check applies; omitted, it always applies. */
  applicability: v.optional(TaktMachineCheckApplicabilitySchema),
  /** Machine checks: hand the command the approved Quint trace of a Manager/Director goal. */
  quint_replay: v.optional(v.boolean()),
  /** Block-level: run unscoped machine checks only on steps that may edit files. */
  machine_checks_edit_only: v.optional(v.boolean()),
});

type TaktCheckOverride = v.InferOutput<typeof TaktCheckOverrideSchema>;

/** `takt` keys that mean something only on a machine check. */
const MACHINE_CHECK_ONLY_KEYS = [
  "enforcement",
  "max_attempts",
  "on_exhausted",
  "applicability",
  "quint_replay",
] as const;

/** `takt` keys that mean something only on a legacy command gate. */
const COMMAND_GATE_ONLY_KEYS = ["run_at", "covers", "guidance"] as const;

/** A machine-check binding: the definition ID it uses. Retry settings live in the definition. */
type TaktMachineCheckBinding = { uses: string };

/** A `quality_gates` entry: an AI completion directive, or a command gate. */
type TaktQualityGate = string | Record<string, unknown>;

/**
 * Build the gate a single check contributes. A `command` in the `takt` block
 * makes it a command gate — Takt runs the command after the agent step and
 * fails the gate on a non-zero exit — otherwise the check body is the directive
 * text injected into the step prompt.
 */
function toQualityGate({
  rulesyncCheck,
  override,
  logger,
}: {
  rulesyncCheck: RulesyncCheck;
  override: TaktCheckOverride;
  logger?: Logger;
}): TaktQualityGate {
  if (override.command !== undefined) {
    const dropBeforeReportOnlyFields = hasBeforeReportOnlyFieldsWithoutRunAt(override);
    if (dropBeforeReportOnlyFields) {
      logger?.warn(
        `Takt checks: ${join(RULESYNC_CHECKS_RELATIVE_DIR_PATH, rulesyncCheck.getRelativeFilePath())} ` +
          `sets \`covers\` or \`guidance\` without \`run_at: before_report\`. Takt accepts them only ` +
          `on a before-report gate and would refuse to load config.yaml, so they are not written.`,
      );
    }
    return {
      type: "command",
      // Takt's own logs identify a gate by `name`, so fall back to the check's
      // file stem rather than leaving it unnamed.
      name: override.name ?? checkStem(rulesyncCheck),
      command: override.command,
      ...(override.cwd !== undefined && { cwd: override.cwd }),
      ...(override.timeout_ms !== undefined && { timeout_ms: override.timeout_ms }),
      ...(override.run_at !== undefined && { run_at: override.run_at }),
      ...(!dropBeforeReportOnlyFields &&
        override.covers !== undefined && { covers: override.covers }),
      ...(!dropBeforeReportOnlyFields &&
        override.guidance !== undefined && { guidance: override.guidance }),
    };
  }
  const body = rulesyncCheck.getBody().trim();
  const description = rulesyncCheck.getFrontmatter().description?.trim();
  // A gate is one directive string. The body is the authored text; the
  // description is a summary, used only when there is no body to inject.
  return body.length > 0 ? body : (description ?? checkStem(rulesyncCheck));
}

function checkPathOf(rulesyncCheck: RulesyncCheck): string {
  return join(RULESYNC_CHECKS_RELATIVE_DIR_PATH, rulesyncCheck.getRelativeFilePath());
}

/**
 * The enforcement a machine check gets: the `takt.enforcement` it states, or
 * else one derived from the canonical `severity` — `low` / `medium` findings
 * are reported without blocking (`advisory`), `high` / `critical` ones retry
 * and block the step (`required`). With neither, nothing is written and Takt
 * applies its own default, `required`.
 */
function enforcementOf({
  rulesyncCheck,
  override,
}: {
  rulesyncCheck: RulesyncCheck;
  override: TaktCheckOverride;
}): TaktMachineCheckEnforcement | undefined {
  if (override.enforcement !== undefined) {
    return override.enforcement;
  }
  switch (rulesyncCheck.getFrontmatter().severity) {
    case "low":
    case "medium":
      return "advisory";
    case "high":
    case "critical":
      return "required";
    default:
      return undefined;
  }
}

/**
 * Whether a check becomes a machine check. `machine_check: true` asks for one,
 * but it needs a command to run, and Takt has no persona axis for machine
 * checks — so either gap falls back to the legacy output, with a warning.
 */
function isMachineCheck({
  rulesyncCheck,
  override,
  logger,
}: {
  rulesyncCheck: RulesyncCheck;
  override: TaktCheckOverride;
  logger?: Logger;
}): boolean {
  if (override.machine_check !== true) {
    const ignored = MACHINE_CHECK_ONLY_KEYS.filter((key) => override[key] !== undefined);
    if (ignored.length > 0) {
      logger?.warn(
        `Takt checks: ${checkPathOf(rulesyncCheck)} sets ${ignored.map((key) => `\`${key}\``).join(", ")} ` +
          `without \`machine_check: true\`. They apply only to machine checks, so they are not written.`,
      );
    }
    return false;
  }
  if (override.command === undefined) {
    logger?.warn(
      `Takt checks: ${checkPathOf(rulesyncCheck)} sets \`machine_check: true\` without a \`command\`. ` +
        `A machine check needs a command to run, so it is written as a quality gate instead.`,
    );
    return false;
  }
  if ((override.personas ?? []).length > 0) {
    logger?.warn(
      `Takt checks: ${checkPathOf(rulesyncCheck)} scopes a machine check to \`personas\`, but Takt ` +
        `has no persona-level machine checks. It is written as a command quality gate instead.`,
    );
    return false;
  }
  return true;
}

/**
 * Build the definition a machine check writes under `.takt/checks/`. The retry
 * settings go into the definition's `defaults`, since rulesync owns the file;
 * the binding in `config.yaml` then only names it.
 */
function toMachineCheckDefinition({
  rulesyncCheck,
  override,
  command,
  id,
  logger,
}: {
  rulesyncCheck: RulesyncCheck;
  override: TaktCheckOverride;
  command: string;
  id: string;
  logger?: Logger;
}): TaktMachineCheckDefinitionData {
  const gateOnly = COMMAND_GATE_ONLY_KEYS.filter((key) => override[key] !== undefined);
  if (gateOnly.length > 0) {
    logger?.warn(
      `Takt checks: ${checkPathOf(rulesyncCheck)} sets ${gateOnly.map((key) => `\`${key}\``).join(", ")} ` +
        `on a machine check. They apply only to command quality gates, so they are not written.`,
    );
  }
  // Takt 0.81.0 can show guidance beside a check, but only from a directory
  // definition, which Takt 0.80.0 refuses together with every workflow.
  if (rulesyncCheck.getBody().trim() !== "") {
    const message =
      `Takt checks: ${checkPathOf(rulesyncCheck)} is a machine check, which has no place for the ` +
      `check's body, so it is not written. To give the agent that text, put it in a second check ` +
      `without a \`command\`.`;
    // The other tools a check targets need its body, so there it is no mistake
    // to warn about.
    const targets = rulesyncCheck.getFrontmatter().targets;
    if (targets.every((target) => target === "takt")) {
      logger?.warn(message);
    } else {
      logger?.info(message);
    }
  }
  const enforcement = enforcementOf({ rulesyncCheck, override });
  const dropRetry =
    enforcement === "advisory" &&
    (override.max_attempts !== undefined || override.on_exhausted !== undefined);
  if (dropRetry) {
    logger?.warn(
      `Takt checks: ${checkPathOf(rulesyncCheck)} is an advisory machine check, which never retries, ` +
        `and Takt refuses \`max_attempts\` / \`on_exhausted\` on one, so they are not written.`,
    );
  }
  return {
    name: id,
    executor: {
      type: "command",
      command,
      ...(override.cwd !== undefined && { cwd: override.cwd }),
      ...(override.timeout_ms !== undefined && { timeout_ms: override.timeout_ms }),
      ...(override.quint_replay !== undefined && { quint_replay: override.quint_replay }),
    },
    applicability: override.applicability ?? {},
    defaults: {
      ...(enforcement !== undefined && { enforcement }),
      ...(!dropRetry &&
        override.max_attempts !== undefined && { max_attempts: override.max_attempts }),
      ...(!dropRetry &&
        override.on_exhausted !== undefined && { on_exhausted: override.on_exhausted }),
    },
  };
}

/**
 * Machine-check bindings in an existing `workflow_overrides` block that name a
 * definition outside rulesync's namespace — a bundled check such as
 * `ai-antipattern/redundant-optional-call`, or one of the user's own. Rulesync
 * cannot express them, so they are carried over on every generate instead of
 * being dropped with the rest of the rewritten block.
 */
type ForeignMachineChecks = {
  shared: unknown[];
  steps: Map<string, unknown[]>;
  editOnly: boolean;
};

function foreignMachineChecksOf({
  overrides,
  global,
}: {
  overrides: unknown;
  global: boolean;
}): ForeignMachineChecks {
  const foreign = (bindings: unknown): unknown[] =>
    Array.isArray(bindings)
      ? bindings.filter(
          (binding) =>
            !isPlainObject(binding) || !isOwnMachineCheckId({ uses: binding.uses, global }),
        )
      : [];
  if (!isPlainObject(overrides)) {
    return { shared: [], steps: new Map(), editOnly: false };
  }
  const steps = new Map<string, unknown[]>();
  if (isPlainObject(overrides.steps)) {
    for (const [name, block] of Object.entries(overrides.steps)) {
      const bindings = isPlainObject(block) ? foreign(block.machine_checks) : [];
      if (bindings.length > 0) {
        steps.set(name, bindings);
      }
    }
  }
  return {
    shared: foreign(overrides.machine_checks),
    steps,
    editOnly: overrides.machine_checks_edit_only === true,
  };
}

/** Whether no foreign binding is left to carry over. */
function isEmptyForeign(foreign: ForeignMachineChecks): boolean {
  return foreign.shared.length === 0 && foreign.steps.size === 0;
}

type GateEntry = { gate: TaktQualityGate; override: TaktCheckOverride };
type MachineCheckEntry = { binding: TaktMachineCheckBinding; override: TaktCheckOverride };

/**
 * A block-level `*_edit_only` switch: on when any entry asks for it. Upstream
 * applies it only to the unscoped entries, so the reach it narrows is exactly
 * the other entries' unscoped ones — which is what the warning is about.
 */
function blockEditOnly({
  entries,
  key,
  noun,
  logger,
}: {
  entries: { override: TaktCheckOverride; unscoped: boolean }[];
  key: "quality_gates_edit_only" | "machine_checks_edit_only";
  noun: { block: string; entry: string; scopes: string };
  logger?: Logger;
}): boolean {
  const editOnly = entries.some(({ override }) => override[key] === true);
  const narrowsOthers = entries.some(
    ({ override, unscoped }) => override[key] !== true && unscoped,
  );
  if (editOnly && narrowsOthers) {
    logger?.warn(
      `Takt checks: \`${key}\` is a property of the whole ${noun.block} block, so every ` +
        `${noun.entry} without a ${noun.scopes} scope now runs only on steps that may edit files, ` +
        `not just the check that set it. Scoped ${noun.entry}s are unaffected.`,
    );
  }
  return editOnly;
}

/** Entries grouped by where they go in `workflow_overrides`. */
type GroupedEntries<T> = {
  topLevel: T[];
  steps: Map<string, T[]>;
  editOnly: boolean;
};

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  map.set(key, [...(map.get(key) ?? []), value]);
}

/**
 * Group the gates: unscoped ones at the top level, step/persona-scoped ones
 * under their own keys. Takt merges quality gates additively (project > global
 * > workflow YAML) and dedupes, so a gate naming both a step and a persona is
 * written to both.
 */
function groupQualityGates(
  entries: GateEntry[],
  logger?: Logger,
): GroupedEntries<TaktQualityGate> & { personas: Map<string, TaktQualityGate[]> } {
  const topLevel: TaktQualityGate[] = [];
  // Maps rather than objects: a step literally named `__proto__` must not
  // resolve to `Object.prototype`.
  const steps = new Map<string, TaktQualityGate[]>();
  const personas = new Map<string, TaktQualityGate[]>();

  const unscoped = new Set<number>();
  for (const [index, { gate, override }] of entries.entries()) {
    const scopedSteps = override.steps ?? [];
    const scopedPersonas = override.personas ?? [];
    if (scopedSteps.length === 0 && scopedPersonas.length === 0) {
      topLevel.push(gate);
      unscoped.add(index);
      continue;
    }
    for (const step of scopedSteps) {
      pushTo(steps, step, gate);
    }
    for (const persona of scopedPersonas) {
      pushTo(personas, persona, gate);
    }
  }

  // `quality_gates_edit_only` is a property of the whole block, not of one gate,
  // so any check asking for it turns it on for all of them. Upstream applies it
  // to the unscoped gates only — a gate under `steps` or `personas` runs either
  // way — so the reach it narrows is exactly the other checks' top-level gates.
  // By position, not by gate value: two checks can carry the same directive text.
  const editOnly = blockEditOnly({
    entries: entries.map(({ override }, index) => ({ override, unscoped: unscoped.has(index) })),
    key: "quality_gates_edit_only",
    noun: { block: "quality-gate", entry: "gate", scopes: "`steps` or `personas`" },
    logger,
  });
  return { topLevel, steps, personas, editOnly };
}

/**
 * Group the machine-check bindings: the foreign ones first, as they were, then
 * rulesync's — unscoped at the top level, step-scoped under their steps. Takt
 * has no persona axis for machine checks.
 */
function groupMachineChecks({
  entries,
  foreign,
  logger,
}: {
  entries: MachineCheckEntry[];
  foreign: ForeignMachineChecks;
  logger?: Logger;
}): GroupedEntries<unknown> {
  const topLevel: unknown[] = [...foreign.shared];
  const steps = new Map<string, unknown[]>(
    [...foreign.steps].map(([name, bindings]) => [name, [...bindings]]),
  );
  for (const { binding, override } of entries) {
    const scopedSteps = override.steps ?? [];
    if (scopedSteps.length === 0) {
      topLevel.push(binding);
      continue;
    }
    // Takt refuses the same `uses` twice in one list, so a step named twice in
    // `steps` gets the binding once.
    for (const step of new Set(scopedSteps)) {
      pushTo(steps, step, binding);
    }
  }
  const ownEditOnly = blockEditOnly({
    entries: entries.map(({ override }) => ({
      override,
      unscoped: (override.steps ?? []).length === 0,
    })),
    key: "machine_checks_edit_only",
    noun: { block: "machine-check", entry: "machine check", scopes: "`steps`" },
    logger,
  });
  // A switch the user set for their own shared bindings stays with them —
  // and, being block-level, reaches rulesync's unscoped machine checks too.
  const inheritedEditOnly = !ownEditOnly && foreign.editOnly && foreign.shared.length > 0;
  if (inheritedEditOnly && entries.some(({ override }) => (override.steps ?? []).length === 0)) {
    logger?.warn(
      `Takt checks: config.yaml sets \`machine_checks_edit_only: true\` for its own machine-check ` +
        `bindings, and it is kept. Being a property of the whole block, it also makes rulesync's ` +
        `machine checks without a \`steps\` scope run only on steps that may edit files.`,
    );
  }
  return { topLevel, steps, editOnly: ownEditOnly || inheritedEditOnly };
}

/** A name-sorted object of `{ [name]: block }` from per-name lists. */
function toNamedBlocks(
  names: Iterable<string>,
  blockOf: (name: string) => Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    [...new Set(names)].toSorted((a, b) => a.localeCompare(b)).map((name) => [name, blockOf(name)]),
  );
}

/**
 * Build the `workflow_overrides` block from the gates and machine-check
 * bindings, or `undefined` when nothing is left to write.
 */
function buildWorkflowOverrides({
  gateEntries,
  machineCheckEntries,
  foreign,
  logger,
}: {
  gateEntries: GateEntry[];
  machineCheckEntries: MachineCheckEntry[];
  foreign: ForeignMachineChecks;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  const gates = groupQualityGates(gateEntries, logger);
  const machine = groupMachineChecks({ entries: machineCheckEntries, foreign, logger });

  const stepNames = [...gates.steps.keys(), ...machine.steps.keys()];
  const block = {
    ...(gates.topLevel.length > 0 && { quality_gates: gates.topLevel }),
    ...(gates.editOnly && { quality_gates_edit_only: true }),
    ...(machine.topLevel.length > 0 && { machine_checks: machine.topLevel }),
    ...(machine.editOnly && { machine_checks_edit_only: true }),
    ...(stepNames.length > 0 && {
      steps: toNamedBlocks(stepNames, (name) => {
        const stepGates = gates.steps.get(name);
        const bindings = machine.steps.get(name);
        return {
          ...(stepGates !== undefined && { quality_gates: stepGates }),
          ...(bindings !== undefined && { machine_checks: bindings }),
        };
      }),
    }),
    ...(gates.personas.size > 0 && {
      personas: toNamedBlocks(gates.personas.keys(), (name) => ({
        quality_gates: gates.personas.get(name),
      })),
    }),
  };
  return Object.keys(block).length > 0 ? block : undefined;
}

/** Turn a gate back into the check it was generated from. */
function toRulesyncCheckFromGate({
  gate,
  index,
  scope,
  editOnly,
}: {
  gate: TaktQualityGate;
  index: number;
  scope?: { key: "steps" | "personas"; name: string };
  editOnly: boolean;
}): RulesyncCheck | undefined {
  // `quality_gates_edit_only` is block-level on the Takt side, so it is restored
  // onto every check: generate turns it on when *any* check asks for it, which
  // round-trips the block back to the same value.
  const scopeOverride = {
    ...(scope && { [scope.key]: [scope.name] }),
    ...(editOnly && { quality_gates_edit_only: true }),
  };

  if (typeof gate === "string") {
    return new RulesyncCheck({
      outputRoot: ".",
      relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
      relativeFilePath: `${slugForGate({ gate, index, scope })}.md`,
      frontmatter: {
        // Plain prose applies to any tool, so this imports like an Amp or Hermes
        // check does. A command gate below does not: its body is empty, which
        // would generate an empty check everywhere else.
        targets: ["*"],
        ...(Object.keys(scopeOverride).length > 0 && { takt: scopeOverride }),
      },
      body: gate,
    });
  }

  if (!isPlainObject(gate) || gate.type !== "command" || typeof gate.command !== "string") {
    // Not a shape Takt itself accepts; leave it in config.yaml untouched rather
    // than inventing a check for it.
    return undefined;
  }

  const { type: _type, ...rest } = gate;
  // A hand-edited gate can carry a field of the wrong type. Importing it would
  // write a check the next generate refuses to convert, taking the whole
  // generate down, so the gate stays in config.yaml instead.
  // The same goes for `covers` / `guidance` without `run_at: before_report`,
  // which Takt itself refuses to load.
  const commandResult = v.safeParse(TaktCommandGateSchema, rest);
  if (!commandResult.success || hasBeforeReportOnlyFieldsWithoutRunAt(commandResult.data)) {
    return undefined;
  }
  const commandFields = commandResult.data;
  return new RulesyncCheck({
    outputRoot: ".",
    relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
    relativeFilePath: `${slugForGate({ gate, index, scope })}.md`,
    frontmatter: {
      targets: ["takt"],
      takt: { ...commandFields, ...scopeOverride },
    },
    body: "",
  });
}

/**
 * The per-binding overrides Takt accepts on top of a definition's defaults.
 * A hand edit can put them on a binding rulesync wrote with `uses` alone.
 */
const TaktMachineCheckBindingOverridesSchema = v.object({
  enforcement: v.optional(v.picklist(TAKT_MACHINE_CHECK_ENFORCEMENTS)),
  max_attempts: v.optional(v.pipe(v.number(), v.gtValue(0), v.safeInteger())),
  on_exhausted: v.optional(v.picklist(TAKT_MACHINE_CHECK_ON_EXHAUSTED)),
});

type TaktMachineCheckBindingOverrides = v.InferOutput<
  typeof TaktMachineCheckBindingOverridesSchema
>;

const BINDING_OVERRIDE_KEYS = ["enforcement", "max_attempts", "on_exhausted"] as const;

function haveSameBindingOverrides(
  a: TaktMachineCheckBindingOverrides,
  b: TaktMachineCheckBindingOverrides,
): boolean {
  return BINDING_OVERRIDE_KEYS.every((key) => a[key] === b[key]);
}

function describeBindingOverrides(overrides: TaktMachineCheckBindingOverrides): string {
  const stated = BINDING_OVERRIDE_KEYS.filter((key) => overrides[key] !== undefined).map(
    (key) => `${key}: ${String(overrides[key])}`,
  );
  return stated.length > 0 ? stated.join(", ") : "the definition's defaults";
}

/** Where an owned machine check is bound in `workflow_overrides`. */
type MachineCheckPlacement = {
  shared: boolean;
  steps: string[];
  bindingOverrides: TaktMachineCheckBindingOverrides;
};

/**
 * Turn a machine check rulesync wrote back into the check it came from. The
 * definition supplies the command and its defaults; a value set on the binding
 * wins, as it does in Takt.
 */
function toRulesyncCheckFromMachineCheck({
  id,
  placement,
  definition,
  editOnly,
  fileName,
}: {
  id: string;
  placement: MachineCheckPlacement;
  definition: TaktMachineCheckDefinitionData;
  editOnly: boolean;
  fileName: string;
}): RulesyncCheck {
  const { executor, applicability, defaults } = definition;
  const enforcement = placement.bindingOverrides.enforcement ?? defaults.enforcement;
  const maxAttempts = placement.bindingOverrides.max_attempts ?? defaults.max_attempts;
  const onExhausted = placement.bindingOverrides.on_exhausted ?? defaults.on_exhausted;
  return new RulesyncCheck({
    outputRoot: ".",
    relativeDirPath: RULESYNC_CHECKS_RELATIVE_DIR_PATH,
    relativeFilePath: `${fileName}.md`,
    frontmatter: {
      targets: ["takt"],
      takt: {
        machine_check: true,
        // The definition is named after the check, so a different file name
        // (two imports colliding) keeps the ID through `name`.
        ...(fileName !== machineCheckNameOf(id) && { name: machineCheckNameOf(id) }),
        command: executor.command,
        ...(executor.cwd !== undefined && { cwd: executor.cwd }),
        ...(executor.timeout_ms !== undefined && { timeout_ms: executor.timeout_ms }),
        ...(executor.quint_replay !== undefined && { quint_replay: executor.quint_replay }),
        ...(Object.keys(applicability).length > 0 && { applicability }),
        ...(enforcement !== undefined && { enforcement }),
        ...(maxAttempts !== undefined && { max_attempts: maxAttempts }),
        ...(onExhausted !== undefined && { on_exhausted: onExhausted }),
        ...(!placement.shared && placement.steps.length > 0 && { steps: placement.steps }),
        ...(editOnly && { machine_checks_edit_only: true }),
      },
    },
    body: "",
  });
}

function slugForGate({
  gate,
  index,
  scope,
}: {
  gate: TaktQualityGate;
  index: number;
  scope?: { key: "steps" | "personas"; name: string };
}): string {
  const source =
    typeof gate === "string"
      ? gate
      : typeof gate.name === "string"
        ? gate.name
        : typeof gate.command === "string"
          ? gate.command
          : "";
  const slug = slugifyCheckName(source);
  // The scope name comes from someone else's config.yaml on import, so it goes
  // through the same slug rules as the gate text: a raw `feature/review` would
  // write a nested file the loader (a flat listing) never reads back.
  const prefix = scope ? `${slugifyCheckName(scope.name)}-` : "";
  // The index keeps two gates that slugify the same from overwriting each other.
  return `${prefix}${slug.length > 0 ? slug : "quality-gate"}-${index + 1}`;
}

/**
 * Checks adapter for Takt (`.takt/config.yaml` project / `~/.takt/config.yaml`
 * global).
 *
 * Takt calls these **quality gates**. They live in the `workflow_overrides`
 * block of the shared config rather than in files of their own, so every
 * `.rulesync/checks/*.md` targeting Takt collapses into one output file — hence
 * {@link fromRulesyncChecks} rather than the usual per-check conversion.
 *
 * A check becomes one gate:
 *   - by default a **string gate**, the body text, which Takt injects into the
 *     agent step prompt as a completion directive;
 *   - with `command` in the check's `takt` frontmatter block, a **command
 *     gate** (`{type: command, name, command, cwd, timeout_ms}`), which Takt
 *     runs after the step (since 0.62.0: after rule resolution and before the
 *     transition, unless the selected rule sets `command_gates: skip`) and
 *     fails on a non-zero exit code. `run_at: before_report` (Takt 0.78.0+)
 *     moves it to after the work phase and before report generation, and only
 *     then may it carry `covers` and `guidance`;
 *   - with `command` and `machine_check: true`, an **external machine check**
 *     (Takt 0.80.0+), which upstream now recommends over command gates: a
 *     definition file `.takt/checks/rulesync/<name>.yaml`
 *     (`~/.takt/checks/rulesync-global/<name>.yaml` in global mode, so the two
 *     scopes never share an ID, which Takt refuses) bound by ID in
 *     `workflow_overrides.machine_checks`. Those files are
 *     {@link TaktMachineCheckDefinition}s returned beside `config.yaml`.
 *
 * `steps` / `personas` in that block scope a gate to named workflow steps or
 * personas (`workflow_overrides.steps.<step>.quality_gates`); an unscoped gate
 * applies everywhere. `quality_gates_edit_only` is a property of the block as a
 * whole, so one check setting it turns it on for all of them — but it reaches
 * only the unscoped gates, since Takt runs a scoped gate either way. Machine
 * checks scope by `steps` only, and have `machine_checks_edit_only`.
 *
 * `workflow_command_gates.custom_scripts` — the default-deny policy that admits
 * command gates declared in *workflow YAML* — is deliberately not written here.
 * Takt validates it against workflow-declared gates only, and it is authorable
 * through the `takt` block of `.rulesync/permissions.*`, which owns the security
 * policies. The same goes for `workflow_machine_checks.custom_scripts`, which
 * Takt *does* require before it runs a machine check's command: rulesync never
 * switches it on by itself.
 *
 * `workflow_overrides` is owned by this feature in the shared config: it is
 * rewritten from `.rulesync/checks/` on every generate, while every other key of
 * `config.yaml` is preserved and the file is never deleted. The one exception
 * inside the block is a machine-check binding outside rulesync's namespace,
 * which rulesync cannot express and so carries over.
 *
 * @see https://github.com/nrslib/takt/blob/main/docs/workflows.md
 */
export class TaktCheck extends SingleFileToolCheck {
  /** Owned definition files by ID, read alongside `config.yaml` for import. */
  private readonly machineCheckDefinitions: ReadonlyMap<string, string>;

  constructor({
    machineCheckDefinitions = new Map(),
    ...params
  }: AiFileParams & { machineCheckDefinitions?: ReadonlyMap<string, string> }) {
    super(params);
    this.machineCheckDefinitions = machineCheckDefinitions;
  }

  override isDeletable(): boolean {
    // config.yaml holds the rest of Takt's settings.
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolCheckSettablePaths {
    // The directory drives the processor's import glob; naming the file keeps
    // consumers that would otherwise claim the whole `.takt/` tree — which the
    // user fills with workflows and facets — narrowed to the one file written.
    return { relativeDirPath: TAKT_DIR, relativeFilePath: TAKT_CONFIG_FILE_NAME };
  }

  static isTargetedByRulesyncCheck(rulesyncCheck: RulesyncCheck): boolean {
    return this.isTargetedByRulesyncCheckDefault({ rulesyncCheck, toolTarget: "takt" });
  }

  protected static override getDisplayName(): string {
    return "Takt";
  }

  /**
   * `config.yaml`, read together with the owned definitions its bindings name;
   * or, for a path in one of rulesync's definition namespaces (the processor's
   * glob lists them too), that definition on its own.
   */
  static override async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    global = false,
  }: ToolCheckFromFileParams): Promise<SingleFileToolCheck> {
    const { relativeDirPath } = this.getSingleFilePaths({ global });
    if (ownedDefinitionNamespaceOf(relativeFilePath) !== undefined) {
      return new TaktMachineCheckDefinition({
        outputRoot,
        relativeDirPath,
        relativeFilePath,
        fileContent:
          (await readFileContentOrNull(join(outputRoot, relativeDirPath, relativeFilePath))) ?? "",
        global,
      });
    }
    const { relativeFilePath: configFileName, filePath } = this.getSingleFilePath({
      outputRoot,
      global,
    });
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";
    const machineCheckDefinitions = new Map<string, string>();
    for (const id of ownMachineCheckIdsOf({ fileContent, filePath, global })) {
      const content = await readFileContentOrNull(
        join(outputRoot, relativeDirPath, machineCheckRelativeFilePath(id)),
      );
      if (content !== null) {
        machineCheckDefinitions.set(id, content);
      }
    }
    return new TaktCheck({
      outputRoot,
      relativeDirPath,
      relativeFilePath: configFileName,
      fileContent,
      global,
      machineCheckDefinitions,
    });
  }

  static override forDeletion(params: ToolCheckForDeletionParams): SingleFileToolCheck {
    if (ownedDefinitionNamespaceOf(params.relativeFilePath) !== undefined) {
      return new TaktMachineCheckDefinition({
        outputRoot: params.outputRoot ?? process.cwd(),
        relativeDirPath: params.relativeDirPath,
        relativeFilePath: params.relativeFilePath,
        fileContent: "",
        validate: false,
        global: params.global ?? false,
      });
    }
    return super.forDeletion(params);
  }

  static async fromRulesyncChecks({
    outputRoot = process.cwd(),
    rulesyncChecks,
    global = false,
    logger,
  }: ToolCheckFromRulesyncChecksParams): Promise<SingleFileToolCheck[]> {
    const {
      relativeDirPath,
      relativeFilePath: configFileName,
      filePath,
    } = this.getSingleFilePath({ outputRoot, global });
    // Read without initializing so a dry-run does not create the user's
    // config.yaml as a side effect (mirrors the Takt MCP/permissions adapters).
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const existing = parseSharedConfig({
      format: "yaml",
      fileContent: existingContent,
      filePath,
      invalidRootPolicy: "error",
    });
    const foreign = foreignMachineChecksOf({
      overrides: existing[TAKT_WORKFLOW_OVERRIDES_KEY],
      global,
    });

    const buildConfigFile = (patch: Record<string, unknown>): TaktCheck =>
      new TaktCheck({
        outputRoot,
        relativeDirPath,
        relativeFilePath: configFileName,
        fileContent: applySharedConfigPatch({
          fileKey: TAKT_CONFIG_SHARED_FILE_KEY,
          feature: "checks",
          existingContent,
          patch,
          filePath,
        }),
        global,
      });

    if (rulesyncChecks.length === 0) {
      // Checks exist but none name Takt. There is no block to write, so a
      // project without a config.yaml does not get one — but a block a previous
      // generate left behind is still rulesync's to retract, or removing the
      // last Takt check would leave its gates running forever.
      if (existing[TAKT_WORKFLOW_OVERRIDES_KEY] === undefined) {
        return [];
      }
      logger?.warn(
        `Takt checks: no check targets Takt, so the rulesync-owned quality gates and machine ` +
          `checks in ${filePath} are being removed.`,
      );
      return [
        buildConfigFile({
          [TAKT_WORKFLOW_OVERRIDES_KEY]: isEmptyForeign(foreign)
            ? undefined
            : buildWorkflowOverrides({ gateEntries: [], machineCheckEntries: [], foreign, logger }),
        }),
      ];
    }

    const namespace = machineCheckNamespace(global);
    const usedNames = new Set<string>();
    const gateEntries: GateEntry[] = [];
    const machineCheckEntries: MachineCheckEntry[] = [];
    const definitionFiles: TaktMachineCheckDefinition[] = [];
    for (const rulesyncCheck of rulesyncChecks) {
      const override = parseCheckOverride({
        raw: rulesyncCheck.getFrontmatter().takt,
        filePath: checkPathOf(rulesyncCheck),
        section: "takt",
        schema: TaktCheckOverrideSchema,
        logger,
      });
      if (!isMachineCheck({ rulesyncCheck, override, logger }) || override.command === undefined) {
        gateEntries.push({ gate: toQualityGate({ rulesyncCheck, override, logger }), override });
        continue;
      }
      // Takt requires the ID to match the definition's path, with lowercase
      // name rules; the slug satisfies both, and the suffix keeps two checks
      // that slugify the same apart.
      const name = uniqueCheckName({
        preferred: slugifyCheckName(override.name ?? checkStem(rulesyncCheck)) || "check",
        used: usedNames,
      });
      const id = `${namespace}/${name}`;
      const definition = toMachineCheckDefinition({
        rulesyncCheck,
        override,
        command: override.command,
        id,
        logger,
      });
      definitionFiles.push(
        new TaktMachineCheckDefinition({
          outputRoot,
          relativeDirPath,
          relativeFilePath: machineCheckRelativeFilePath(id),
          fileContent: dumpMachineCheckDefinition(definition),
          global,
        }),
      );
      machineCheckEntries.push({ binding: { uses: id }, override });
    }

    return [
      buildConfigFile({
        [TAKT_WORKFLOW_OVERRIDES_KEY]: buildWorkflowOverrides({
          gateEntries,
          machineCheckEntries,
          foreign,
          logger,
        }),
      }),
      ...definitionFiles,
    ];
  }

  toRulesyncCheck(): RulesyncCheck {
    const checks = this.toRulesyncChecks();
    const first = checks[0];
    if (!first) {
      throw new Error(
        `No quality gates found in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}.`,
      );
    }
    return first;
  }

  override toRulesyncChecks({ logger }: { logger?: Logger } = {}): RulesyncCheck[] {
    const config = parseSharedConfig({
      format: "yaml",
      fileContent: this.getFileContent(),
      filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      invalidRootPolicy: "error",
    });
    const overrides = config[TAKT_WORKFLOW_OVERRIDES_KEY];
    if (!isPlainObject(overrides)) {
      return [];
    }

    const checks: RulesyncCheck[] = [];
    // Counts every gate seen, not just the importable ones, so two gates that
    // slugify the same never collide on one file name.
    let seen = 0;
    const editOnly = overrides.quality_gates_edit_only === true;
    const collect = (gates: unknown, scope?: { key: "steps" | "personas"; name: string }): void => {
      if (!Array.isArray(gates)) {
        return;
      }
      for (const gate of gates) {
        const check = toRulesyncCheckFromGate({ gate, index: seen, scope, editOnly });
        seen += 1;
        if (check) {
          checks.push(check);
        }
      }
    };

    collect(overrides.quality_gates);
    for (const key of ["steps", "personas"] as const) {
      const scoped = overrides[key];
      if (!isPlainObject(scoped)) {
        continue;
      }
      for (const [name, block] of Object.entries(scoped)) {
        if (isPlainObject(block)) {
          collect(block.quality_gates, { key, name });
        }
      }
    }

    return [...checks, ...this.machineChecksToRulesyncChecks({ overrides, checks, logger })];
  }

  /**
   * The machine checks bound to definitions rulesync owns. A binding to any
   * other definition, or to an owned one that is missing or that Takt would
   * not accept, stays in `config.yaml` untouched.
   */
  private machineChecksToRulesyncChecks({
    overrides,
    checks,
    logger,
  }: {
    overrides: Record<string, unknown>;
    checks: RulesyncCheck[];
    logger?: Logger;
  }): RulesyncCheck[] {
    const placements = new Map<string, MachineCheckPlacement>();
    const place = (bindings: unknown, step?: string): void => {
      if (!Array.isArray(bindings)) {
        return;
      }
      for (const binding of bindings) {
        if (
          !isPlainObject(binding) ||
          !isOwnMachineCheckId({ uses: binding.uses, global: this.global })
        ) {
          continue;
        }
        const id = String(binding.uses);
        const bindingOverrides = v.safeParse(TaktMachineCheckBindingOverridesSchema, binding);
        if (!bindingOverrides.success) {
          continue;
        }
        const existing = placements.get(id);
        if (
          existing &&
          !haveSameBindingOverrides(existing.bindingOverrides, bindingOverrides.data)
        ) {
          // One check carries one set of retry settings, so the first binding
          // (shared before steps, steps in file order) decides.
          logger?.warn(
            `Takt checks: the machine check "${id}" is bound more than once with different ` +
              `\`enforcement\` / \`max_attempts\` / \`on_exhausted\` values. The import keeps the ` +
              `first binding's (${describeBindingOverrides(existing.bindingOverrides)}) and drops ` +
              `${step === undefined ? "the shared one's" : `step "${step}"'s`} ` +
              `(${describeBindingOverrides(bindingOverrides.data)}).`,
          );
        }
        const placement = existing ?? {
          shared: false,
          steps: [],
          bindingOverrides: bindingOverrides.data,
        };
        if (step === undefined) {
          placement.shared = true;
        } else if (!placement.steps.includes(step)) {
          placement.steps.push(step);
        }
        placements.set(id, placement);
      }
    };
    place(overrides.machine_checks);
    if (isPlainObject(overrides.steps)) {
      for (const [name, block] of Object.entries(overrides.steps)) {
        if (isPlainObject(block)) {
          place(block.machine_checks, name);
        }
      }
    }

    const usedNames = new Set(checks.map((check) => checkStem(check)));
    const editOnly = overrides.machine_checks_edit_only === true;
    const imported: RulesyncCheck[] = [];
    for (const [id, placement] of placements) {
      const content = this.machineCheckDefinitions.get(id);
      const definition = content === undefined ? undefined : parseMachineCheckDefinition(content);
      // Takt itself refuses a definition whose name does not match its path.
      if (!definition || definition.name !== id) {
        continue;
      }
      imported.push(
        toRulesyncCheckFromMachineCheck({
          id,
          placement,
          definition,
          editOnly,
          fileName: uniqueCheckName({ preferred: machineCheckNameOf(id), used: usedNames }),
        }),
      );
    }
    return imported;
  }
}

/**
 * The owned definition IDs a `config.yaml` binds, to read before import. A file
 * that does not parse yields none here; the import itself reports it.
 */
function ownMachineCheckIdsOf({
  fileContent,
  filePath,
  global,
}: {
  fileContent: string;
  filePath: string;
  global: boolean;
}): string[] {
  let config: Record<string, unknown>;
  try {
    config = parseSharedConfig({
      format: "yaml",
      fileContent,
      filePath,
      invalidRootPolicy: "error",
    });
  } catch {
    return [];
  }
  const overrides = config[TAKT_WORKFLOW_OVERRIDES_KEY];
  if (!isPlainObject(overrides)) {
    return [];
  }
  const bindingLists: unknown[] = [overrides.machine_checks];
  if (isPlainObject(overrides.steps)) {
    for (const block of Object.values(overrides.steps)) {
      if (isPlainObject(block)) {
        bindingLists.push(block.machine_checks);
      }
    }
  }
  const ids = new Set<string>();
  for (const bindings of bindingLists) {
    if (!Array.isArray(bindings)) {
      continue;
    }
    for (const binding of bindings) {
      if (isPlainObject(binding) && isOwnMachineCheckId({ uses: binding.uses, global })) {
        ids.add(String(binding.uses));
      }
    }
  }
  return [...ids];
}
