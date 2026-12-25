import { isAbsolute, sep } from "node:path";

import { stripControlCharacters } from "../utils/control-characters.js";
import type { GenerateResult } from "./generate.js";
import type { DeletedPath, KeyOperation } from "./orphan-sweep.js";

/**
 * Version of the `plan` document `generate --json` emits. Bump it whenever an
 * existing field changes meaning or a new `action`/`kind` value is added, so a
 * consumer that authorizes operations can refuse a plan it does not understand.
 *
 * - 1: `file`/`directory` writes and deletes.
 * - 2: adds `kind: "key"`, a top-level key of a shared config file.
 * - 3: a `file` deletion is no longer only an orphan the `--delete` sweep
 *   removes; a write can delete a file too (a shared config file it emptied),
 *   with or without `--delete`, where version 2 reported such a removal as a
 *   `write`.
 * - 4: adds `keyPath` to `key` operations, which can now name a key below the
 *   top level of a key Rulesync merges into (a `deep-merge` or `custom`
 *   policy), where version 3 listed only top-level keys Rulesync owns
 *   outright; `key` stays the top-level key, so it no longer always means the
 *   whole of it.
 */
const GENERATE_PLAN_VERSION = 4;

type GeneratePlanOperationBase = {
  action: "write" | "delete";
  feature: string;
  /** Relative to the output root, with `/` separators. */
  path: string;
};

type GeneratePlanOperation =
  | (GeneratePlanOperationBase & { kind: "file" | "directory" })
  | (GeneratePlanOperationBase & {
      kind: "key";
      /**
       * The top-level key of the shared config file at `path` (which the same
       * feature's `file` write operation rewrites) the operation falls under:
       * `keyPath[0]`.
       */
      key: string;
      /**
       * The key the operation adds, changes or removes, as segments from the
       * document root: `[key]` for a top-level key Rulesync owns outright,
       * longer for a key below the top level of one it merges into.
       */
      keyPath: string[];
    });

export type GeneratePlan = {
  version: typeof GENERATE_PLAN_VERSION;
  operations: GeneratePlanOperation[];
};

/**
 * Flatten the per-feature results into one ordered list of operations:
 * features in the order the summary lists them, and within a feature its file
 * writes, then its shared-config key operations, then its deletions — paths
 * sorted within each, and key paths within a path — so repeated previews of the
 * same tree produce identical plans and a preview can be compared with the
 * run it previews.
 */
export function buildGeneratePlan({
  featureResults,
  deletedPathsByFeature,
  keyOperationsByFeature,
}: {
  featureResults: Record<string, { paths: readonly string[] }>;
  deletedPathsByFeature: Readonly<Record<string, readonly DeletedPath[] | undefined>>;
  keyOperationsByFeature: Readonly<Record<string, readonly KeyOperation[] | undefined>>;
}): GeneratePlan {
  const toPlanPath = (path: string): string => path.split(sep).join("/");
  const operations: GeneratePlanOperation[] = [];

  for (const [feature, { paths }] of Object.entries(featureResults)) {
    for (const path of [...new Set(paths.map(toPlanPath))].toSorted()) {
      operations.push({ action: "write", kind: "file", feature, path });
    }
    for (const { action, path, key, keyPath } of keyOperationsByFeature[feature] ?? []) {
      operations.push({
        action,
        kind: "key",
        feature,
        path: toPlanPath(path),
        key,
        keyPath: [...keyPath],
      });
    }
    for (const { path, kind } of deletedPathsByFeature[feature] ?? []) {
      operations.push({ action: "delete", kind, feature, path: toPlanPath(path) });
    }
  }

  return { version: GENERATE_PLAN_VERSION, operations };
}

/**
 * The per-feature written counts and paths of a run, keyed and ordered the way
 * `generate` reports them (the CLI summary, its `--json` `features` field, and
 * the plan). Kept in one place so the CLI and the MCP server cannot drift
 * apart when a feature is added.
 */
export function buildGenerateFeatureResults(
  result: GenerateResult,
): Record<string, { count: number; paths: string[] }> {
  return {
    ignore: { count: result.ignoreCount, paths: result.ignorePaths },
    mcp: { count: result.mcpCount, paths: result.mcpPaths },
    models: { count: result.modelsCount, paths: result.modelsPaths },
    commands: { count: result.commandsCount, paths: result.commandsPaths },
    subagents: { count: result.subagentsCount, paths: result.subagentsPaths },
    skills: { count: result.skillsCount, paths: result.skillsPaths },
    hooks: { count: result.hooksCount, paths: result.hooksPaths },
    permissions: { count: result.permissionsCount, paths: result.permissionsPaths },
    checks: { count: result.checksCount, paths: result.checksPaths },
    workflows: { count: result.workflowsCount, paths: result.workflowsPaths },
    rules: { count: result.rulesCount, paths: result.rulesPaths },
    activation: { count: result.activationCount, paths: result.activationPaths },
    pluginManifest: { count: result.pluginManifestCount, paths: result.pluginManifestPaths },
  };
}

/** The plan of everything a `generate` run wrote and deleted (or would, in preview mode). */
export function buildGeneratePlanFromResult(result: GenerateResult): GeneratePlan {
  return buildGeneratePlan({
    featureResults: buildGenerateFeatureResults(result),
    deletedPathsByFeature: result.deletedPathsByFeature,
    keyOperationsByFeature: result.keyOperationsByFeature,
  });
}

/** A file whose write a run refused (see `AiFile.describeWriteRefusal`). */
export type RefusedWrite = {
  feature: string;
  /**
   * The file as its warning names it: relative to the working directory when
   * it is inside it, with `/` separators, and absolute otherwise, in the
   * platform's own form. With the working directory as the output root (the
   * default) that is a plan operation's path; with several output roots it
   * tells their files apart.
   */
  path: string;
};

/**
 * A refused path as `RefusedWrite.path` holds it: `/` separators for a path
 * relative to the working directory, and an absolute path as the warning
 * spells it (`C:\…` on Windows).
 */
const toRefusedPath = (path: string): string =>
  isAbsolute(path) ? path : path.split(sep).join("/");

/**
 * The files whose write a run refused: left as they are, with a warning,
 * although they are not what the run would make them, so `--check` fails on
 * them. Features in summary order, paths sorted within each. Reported beside
 * the plan rather than in it, since nothing is written or deleted for them.
 */
export function buildRefusedWrites(result: GenerateResult): RefusedWrite[] {
  return toRefusedWrites({
    features: Object.keys(buildGenerateFeatureResults(result)),
    refusedPathsByFeature: result.refusedPathsByFeature,
  });
}

/** The refused paths of each of `features`, in their order, as one list. */
export function toRefusedWrites({
  features,
  refusedPathsByFeature,
}: {
  features: readonly string[];
  refusedPathsByFeature: Readonly<Record<string, readonly string[] | undefined>>;
}): RefusedWrite[] {
  return features.flatMap((feature) =>
    [...new Set((refusedPathsByFeature[feature] ?? []).map(toRefusedPath))]
      .toSorted()
      .map((path) => ({ feature, path })),
  );
}

/**
 * How many files `refused` names: a file several features refused counts once,
 * and the same file under two output roots twice.
 */
export function countRefusedFiles(refused: readonly RefusedWrite[]): number {
  return new Set(refused.map(({ path }) => path)).size;
}

/** How many refused files an error names before it only counts them. */
const MAX_NAMED_REFUSED_FILES = 10;

/**
 * The error of a run that left files out of date because their write was
 * refused. It names them, since `--silent` keeps the warning about each one,
 * and with it the reason, from being printed.
 */
export function describeRefusedWrites({
  refused,
  silent,
}: {
  refused: readonly RefusedWrite[];
  silent: boolean;
}): string {
  const paths = [...new Set(refused.map(({ path }) => path))];
  const named = paths.slice(0, MAX_NAMED_REFUSED_FILES).map(stripControlCharacters).join(", ");
  const rest = paths.length - MAX_NAMED_REFUSED_FILES;
  return (
    `Refused to write ${paths.length} file(s), which stay out of date: ${named}` +
    `${rest > 0 ? ` and ${rest} more` : ""}` +
    (silent ? ". Run without --silent to see why." : " (see the warnings above)")
  );
}
