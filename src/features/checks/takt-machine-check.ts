import { join, posix } from "node:path";

import { dump } from "js-yaml";
import { z } from "zod/mini";

import {
  TAKT_CHECKS_SUBDIR,
  TAKT_DIR,
  TAKT_GLOBAL_MACHINE_CHECK_NAMESPACE,
  TAKT_MACHINE_CHECK_NAMESPACE,
} from "../../constants/takt-paths.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import type { RulesyncCheck } from "./rulesync-check.js";
import { SingleFileToolCheck } from "./single-file-tool-check.js";
import type { ToolCheckSettablePaths } from "./tool-check.js";

/** The extension Takt loads machine-check definitions from (`.yml` too, but rulesync writes this one). */
const TAKT_MACHINE_CHECK_EXTENSION = ".yaml";

export const TAKT_MACHINE_CHECK_ENFORCEMENTS = ["required", "advisory"] as const;
export type TaktMachineCheckEnforcement = (typeof TAKT_MACHINE_CHECK_ENFORCEMENTS)[number];
export const TAKT_MACHINE_CHECK_ON_EXHAUSTED = ["abort", "continue"] as const;

/**
 * Takt rejects absolute paths (UNC and drive-relative ones included) and `..`
 * segments in applicability globs, and refuses the whole definition when one
 * appears — so the check runs here, at generate time, instead of at Takt's load.
 */
function isRepositoryRelativeGlob(pattern: string): boolean {
  const normalized = pattern.replaceAll("\\", "/");
  return (
    !normalized.startsWith("/") &&
    !/^[A-Za-z]:/.test(normalized) &&
    !normalized.split("/").includes("..")
  );
}

const TaktMachineCheckGlobSchema = z
  .string()
  .check(
    z.trim(),
    z.minLength(1),
    z.refine(
      isRepositoryRelativeGlob,
      'applicability globs must be repository-relative and cannot contain ".."',
    ),
  );

/**
 * A machine check's `applicability` (Takt 0.80.0+). Every group is optional and
 * the groups are ANDed; an empty object makes the check unconditional. Mirrors
 * the strict `ApplicabilitySchema` of Takt's `definition-schema.ts` — the plain
 * `z.object` strips any other key, since Takt would refuse the file over it.
 *
 * @see https://github.com/nrslib/takt/blob/main/src/core/workflow/machine-checks/definition-schema.ts
 */
export const TaktMachineCheckApplicabilitySchema = z.object({
  changed_files: z.optional(
    z.object({ any: z.array(TaktMachineCheckGlobSchema).check(z.minLength(1)) }),
  ),
  project_files: z.optional(
    z.object({ any: z.array(TaktMachineCheckGlobSchema).check(z.minLength(1)) }),
  ),
  tools: z.optional(
    z.object({
      all: z
        .array(
          z
            .string()
            .check(
              z.refine(
                (tool) => /^[A-Za-z0-9._-]+$/.test(tool),
                "tools must be bare executable names",
              ),
            ),
        )
        .check(z.minLength(1)),
    }),
  ),
});

export type TaktMachineCheckApplicability = z.infer<typeof TaktMachineCheckApplicabilitySchema>;

/**
 * The fields a rulesync-owned definition carries, read back on import. Only the
 * `command` executor is modelled: rulesync writes no other kind.
 */
const TaktMachineCheckDefinitionSchema = z.object({
  name: z.string(),
  executor: z.object({
    type: z.literal("command"),
    command: z.string().check(z.trim(), z.minLength(1)),
    cwd: z.optional(z.string().check(z.trim(), z.minLength(1))),
    timeout_ms: z.optional(z.number().check(z.int(), z.positive())),
  }),
  applicability: TaktMachineCheckApplicabilitySchema,
  defaults: z.object({
    enforcement: z.optional(z.enum(TAKT_MACHINE_CHECK_ENFORCEMENTS)),
    max_attempts: z.optional(z.number().check(z.int(), z.positive())),
    on_exhausted: z.optional(z.enum(TAKT_MACHINE_CHECK_ON_EXHAUSTED)),
  }),
});

export type TaktMachineCheckDefinitionData = z.infer<typeof TaktMachineCheckDefinitionSchema>;

/** The namespace rulesync owns in the given scope. */
export function machineCheckNamespace(global: boolean): string {
  return global ? TAKT_GLOBAL_MACHINE_CHECK_NAMESPACE : TAKT_MACHINE_CHECK_NAMESPACE;
}

/**
 * Whether a `uses` ID names a definition in the namespace rulesync owns in the
 * given scope. Only `<namespace>/<name>` with Takt's lowercase name rules
 * matches: the ID comes from a hand-editable config.yaml and is turned into a
 * file path on import, so anything else is left alone as someone else's.
 */
export function isOwnMachineCheckId({ uses, global }: { uses: unknown; global: boolean }): boolean {
  if (typeof uses !== "string") {
    return false;
  }
  const prefix = `${machineCheckNamespace(global)}/`;
  return uses.startsWith(prefix) && /^[a-z0-9][a-z0-9-]*$/.test(uses.slice(prefix.length));
}

/**
 * The definition file of an ID, relative to the `.takt` directory. Takt
 * requires the ID to match its `<namespace>/<name>.yaml` path.
 */
export function machineCheckRelativeFilePath(id: string): string {
  return join(
    TAKT_CHECKS_SUBDIR,
    ...id.split("/").slice(0, -1),
    `${machineCheckNameOf(id)}${TAKT_MACHINE_CHECK_EXTENSION}`,
  );
}

/** The last segment of an ID: the definition's file stem. */
export function machineCheckNameOf(id: string): string {
  return id.split("/").at(-1) ?? id;
}

/**
 * Import/deletion globs (relative to `.takt`) for the definitions rulesync
 * owns. Both scopes' namespaces are listed because the factory's pattern is
 * scope-independent; {@link TaktMachineCheckDefinition.isDeletable} keeps the
 * other scope's directory out of a sweep.
 */
export const TAKT_MACHINE_CHECK_FILE_PATTERNS: string[] = [
  TAKT_MACHINE_CHECK_NAMESPACE,
  TAKT_GLOBAL_MACHINE_CHECK_NAMESPACE,
].map((namespace) => posix.join(TAKT_CHECKS_SUBDIR, namespace, `*${TAKT_MACHINE_CHECK_EXTENSION}`));

/**
 * The namespace of a path relative to `.takt`, when it is a definition in one
 * of rulesync's namespaces; `undefined` for anything else (`config.yaml`).
 */
export function ownedDefinitionNamespaceOf(relativeFilePath: string): string | undefined {
  const segments = relativeFilePath.split(/[\\/]/);
  if (segments.length !== 3 || segments[0] !== TAKT_CHECKS_SUBDIR) {
    return undefined;
  }
  const namespace = segments[1];
  return namespace === TAKT_MACHINE_CHECK_NAMESPACE ||
    namespace === TAKT_GLOBAL_MACHINE_CHECK_NAMESPACE
    ? namespace
    : undefined;
}

/** Serialize a definition the way Takt reads it. */
export function dumpMachineCheckDefinition(definition: TaktMachineCheckDefinitionData): string {
  return dump(
    {
      name: definition.name,
      executor: definition.executor,
      applicability: definition.applicability,
      // `scope` is required upstream and `task_diff` is its only value.
      defaults: { scope: "task_diff", ...definition.defaults },
    },
    { lineWidth: -1, noRefs: true },
  );
}

/**
 * Parse a definition file, or `undefined` when it is not one rulesync can turn
 * back into a check (a builtin executor, a hand edit Takt would refuse, or
 * content that is not YAML at all).
 */
export function parseMachineCheckDefinition(
  content: string,
): TaktMachineCheckDefinitionData | undefined {
  let parsed: unknown;
  try {
    parsed = loadYaml(content);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) {
    return undefined;
  }
  const result = TaktMachineCheckDefinitionSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

/**
 * One Takt machine-check definition file, `.takt/checks/rulesync/<name>.yaml`
 * (project) or `~/.takt/checks/rulesync-global/<name>.yaml` (global).
 *
 * It is written beside `config.yaml` by {@link TaktCheck.fromRulesyncChecks},
 * which binds it under `workflow_overrides.machine_checks`. It carries no check
 * of its own on import — `TaktCheck` reads it through the binding — so
 * {@link toRulesyncChecks} is empty. The namespace directory is rulesync's, so
 * a definition no check produces any more is swept by `--delete`.
 */
export class TaktMachineCheckDefinition extends SingleFileToolCheck {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCheckSettablePaths {
    return { relativeDirPath: TAKT_DIR };
  }

  protected static override getDisplayName(): string {
    return "Takt machine check";
  }

  override isDeletable(): boolean {
    // Only this scope's namespace: a project run must not sweep a directory a
    // global run owns, should both ever meet under one root.
    return (
      ownedDefinitionNamespaceOf(this.getRelativeFilePath()) === machineCheckNamespace(this.global)
    );
  }

  toRulesyncCheck(): RulesyncCheck {
    throw new Error(
      `${join(this.getRelativeDirPath(), this.getRelativeFilePath())} is imported through the ` +
        `machine_checks binding in config.yaml, not on its own.`,
    );
  }

  override toRulesyncChecks(): RulesyncCheck[] {
    return [];
  }
}
