import { join } from "node:path";

import { z } from "zod/mini";

import { RULESYNC_CHECKS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import {
  TAKT_CONFIG_FILE_NAME,
  TAKT_DIR,
  TAKT_WORKFLOW_OVERRIDES_KEY,
} from "../../constants/takt-paths.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  TAKT_CONFIG_SHARED_FILE_KEY,
} from "../shared/shared-config-gateway.js";
import { checkStem, parseCheckOverride, slugifyCheckName } from "./check-slug.js";
import { RulesyncCheck } from "./rulesync-check.js";
import { SingleFileToolCheck } from "./single-file-tool-check.js";
import {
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
const TaktCommandGateSchema = z.object({
  command: z.string().check(z.minLength(1)),
  name: z.optional(z.string().check(z.minLength(1))),
  cwd: z.optional(z.string().check(z.minLength(1))),
  timeout_ms: z.optional(z.number().check(z.positive(), z.int())),
  /**
   * Takt 0.78.0+: run the gate after the work phase and before report
   * generation and rule judgment, so a failure buys the step another work
   * attempt instead of a report. Omitted, the gate runs after rule resolution.
   */
  run_at: z.optional(z.literal(TAKT_GATE_RUN_AT_BEFORE_REPORT)),
  /** Completion checks the agent may leave to the gate (`before_report` only). */
  covers: z.optional(z.array(z.string().check(z.trim(), z.minLength(1)))),
  /** Added to the gate's initial notice and failure diagnostic (`before_report` only). */
  guidance: z.optional(z.string().check(z.trim(), z.minLength(1))),
});

type TaktCommandGate = z.infer<typeof TaktCommandGateSchema>;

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
const TaktCheckOverrideSchema = z.looseObject({
  ...TaktCommandGateSchema.def.shape,
  command: z.optional(z.string().check(z.minLength(1))),
  /** Workflow step names this gate applies to; omitted means every step. */
  steps: z.optional(z.array(z.string().check(z.minLength(1)))),
  /** Persona names this gate applies to; omitted means every persona. */
  personas: z.optional(z.array(z.string().check(z.minLength(1)))),
  /** Block-level: run gates only on steps that may edit files. */
  quality_gates_edit_only: z.optional(z.boolean()),
});

type TaktCheckOverride = z.infer<typeof TaktCheckOverrideSchema>;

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

/**
 * Group the gates by where they belong in `workflow_overrides`: unscoped gates
 * at the top level, and step/persona-scoped ones under their own keys. Takt
 * merges the three additively (project > global > workflow YAML) and dedupes,
 * so a gate naming both a step and a persona is written to both.
 */
function buildWorkflowOverrides(
  entries: { gate: TaktQualityGate; override: TaktCheckOverride }[],
  logger?: Logger,
): Record<string, unknown> {
  const topLevel: TaktQualityGate[] = [];
  // Null-prototype: a step literally named `__proto__` would otherwise resolve
  // to `Object.prototype` and make the `??=` below skip its own assignment.
  const steps: Record<string, TaktQualityGate[]> = Object.create(null);
  const personas: Record<string, TaktQualityGate[]> = Object.create(null);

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
      (steps[step] ??= []).push(gate);
    }
    for (const persona of scopedPersonas) {
      (personas[persona] ??= []).push(gate);
    }
  }

  // `quality_gates_edit_only` is a property of the whole block, not of one gate,
  // so any check asking for it turns it on for all of them. Upstream applies it
  // to the unscoped gates only — a gate under `steps` or `personas` runs either
  // way — so the reach it narrows is exactly the other checks' top-level gates.
  const editOnly = entries.some(({ override }) => override.quality_gates_edit_only === true);
  // By position, not by gate value: two checks can carry the same directive text.
  const narrowsOthers = entries.some(
    ({ override }, index) => override.quality_gates_edit_only !== true && unscoped.has(index),
  );
  if (editOnly && narrowsOthers) {
    logger?.warn(
      `Takt checks: \`quality_gates_edit_only\` is a property of the whole quality-gate block, so ` +
        `every gate without a \`steps\` or \`personas\` scope now runs only on steps that may edit ` +
        `files, not just the check that set it. Scoped gates are unaffected.`,
    );
  }

  return {
    ...(topLevel.length > 0 && { quality_gates: topLevel }),
    ...(editOnly && { quality_gates_edit_only: true }),
    ...(Object.keys(steps).length > 0 && { steps: toScopedBlock(steps) }),
    ...(Object.keys(personas).length > 0 && { personas: toScopedBlock(personas) }),
  };
}

function toScopedBlock(grouped: Record<string, TaktQualityGate[]>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(grouped)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([name, gates]) => [name, { quality_gates: gates }]),
  );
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
  const commandResult = TaktCommandGateSchema.safeParse(rest);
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
 *     then may it carry `covers` and `guidance`.
 *
 * `steps` / `personas` in that block scope a gate to named workflow steps or
 * personas (`workflow_overrides.steps.<step>.quality_gates`); an unscoped gate
 * applies everywhere. `quality_gates_edit_only` is a property of the block as a
 * whole, so one check setting it turns it on for all of them — but it reaches
 * only the unscoped gates, since Takt runs a scoped gate either way.
 *
 * `workflow_command_gates.custom_scripts` — the default-deny policy that admits
 * command gates declared in *workflow YAML* — is deliberately not written here.
 * Takt validates it against workflow-declared gates only, and it is authorable
 * through the `takt` block of `.rulesync/permissions.*`, which owns the security
 * policies.
 *
 * `workflow_overrides` is owned by this feature in the shared config: it is
 * rewritten from `.rulesync/checks/` on every generate, while every other key of
 * `config.yaml` is preserved and the file is never deleted.
 *
 * @see https://github.com/nrslib/takt/blob/main/docs/workflows.md
 */
export class TaktCheck extends SingleFileToolCheck {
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

  static async fromRulesyncChecks({
    outputRoot = process.cwd(),
    rulesyncChecks,
    global = false,
    logger,
  }: ToolCheckFromRulesyncChecksParams): Promise<TaktCheck[]> {
    const {
      relativeDirPath,
      relativeFilePath: configFileName,
      filePath,
    } = this.getSingleFilePath({ outputRoot, global });
    // Read without initializing so a dry-run does not create the user's
    // config.yaml as a side effect (mirrors the Takt MCP/permissions adapters).
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";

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
      const existing = parseSharedConfig({
        format: "yaml",
        fileContent: existingContent,
        filePath,
        invalidRootPolicy: "error",
      });
      if (existing[TAKT_WORKFLOW_OVERRIDES_KEY] === undefined) {
        return [];
      }
      logger?.warn(
        `Takt checks: no check targets Takt, so the rulesync-owned quality gates in ${filePath} ` +
          `are being removed.`,
      );
      return [buildConfigFile({ [TAKT_WORKFLOW_OVERRIDES_KEY]: undefined })];
    }

    const entries = rulesyncChecks.map((rulesyncCheck) => {
      const override = parseCheckOverride({
        raw: rulesyncCheck.getFrontmatter().takt,
        filePath: join(RULESYNC_CHECKS_RELATIVE_DIR_PATH, rulesyncCheck.getRelativeFilePath()),
        section: "takt",
        schema: TaktCheckOverrideSchema,
        logger,
      });
      return { gate: toQualityGate({ rulesyncCheck, override, logger }), override };
    });

    return [
      buildConfigFile({ [TAKT_WORKFLOW_OVERRIDES_KEY]: buildWorkflowOverrides(entries, logger) }),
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

  override toRulesyncChecks(): RulesyncCheck[] {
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
    return checks;
  }
}
