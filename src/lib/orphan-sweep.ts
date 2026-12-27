import { dirname, resolve } from "node:path";

import { quoteForLog } from "../utils/control-characters.js";
import { writeLandingPath } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";

/** A path an orphan sweep deleted, or would delete under `--dry-run`/`--check`. */
export type DeletedPath = { path: string; kind: "file" | "directory" };

/**
 * A key a write of a shared config file adds, changes or removes: a top-level
 * key Rulesync owns outright there, or a key below the top level of one it
 * merges into. `keyPath` names it as segments from the document root, and
 * `key` is its first segment; `path` is relative to the output root like
 * {@link DeletedPath.path}.
 */
export type KeyOperation = {
  action: "write" | "delete";
  path: string;
  key: string;
  keyPath: readonly string[];
};

/**
 * What a deferred sweep wrote rather than deleted (or would, under
 * `--dry-run`/`--check`): shared config rewritten to follow the removed files.
 * `paths` are relative to the output root like {@link DeletedPath.path}.
 * `refusedPaths` names the shared config it had to leave as it is, in the form
 * {@link OrphanSweepPlan.recordRefusedPaths} takes.
 */
export type SweepWrites = {
  paths: readonly string[];
  keyOperations: readonly KeyOperation[];
  refusedPaths?: readonly string[];
};

/**
 * Run-scoped bookkeeping that keeps the `--delete` orphan sweep from turning
 * one target's output into another target's orphan.
 *
 * Several targets deliberately write into a single directory — `.agents/agents/`
 * is written by every Antigravity target and by the simulated `agentsmd` one,
 * `.agents/skills/` likewise — but each target's sweep enumerates that directory
 * and compares it against only *its own* expected outputs. A sibling's file,
 * written moments earlier in the same run, therefore looks exactly like a
 * leftover from a previous one.
 *
 * Two things fix that together:
 *
 * - {@link OrphanSweepPlan.registerGenerated} (and its directory-tree sibling
 *   {@link OrphanSweepPlan.registerGeneratedTree}) records every path the run
 *   intends to write, across all targets and all features, so a sweep can tell a
 *   sibling's fresh output from a genuine orphan.
 * - {@link OrphanSweepPlan.defer} holds the sweeps back until every generation
 *   step has written. Registration alone would still depend on target order
 *   (the first target sweeps before the second has written anything), and
 *   deleting a file that a later step immediately rewrites is what makes
 *   `generate --check` report a permanently out-of-date tree.
 *
 * Paths are keyed by {@link resolve} so that the same file reached through
 * different-but-equivalent output roots compares equal. Case folding is
 * deliberately *not* applied: it is a separate, filesystem-dependent concern,
 * and it can only miss a claim, never invent one.
 *
 * The checks a sweep asks before it deletes ({@link OrphanSweepPlan.rejectClaimed}
 * and {@link OrphanSweepPlan.isGeneratedExactly}) also follow symbolic links: a
 * path that matches no claim as spelled is compared again by where it lands.
 * `.cursor/commands` linked to `.claude/commands` is one directory under two
 * spellings, so a file only one tool generates must not read as the other's
 * orphan. Following links only adds matches, so it never sweeps a path the
 * lexical comparison keeps.
 *
 * The landing includes the last segment, so an orphan that is itself a link
 * onto a claimed path (`.cursor/commands/foo.md -> ../../.claude/commands/foo.md`)
 * is kept rather than unlinked: the link is the user's, and keeping it is the
 * answer that never removes something this run cannot account for. A path
 * whose links cannot be followed at all — a cycle, or a parent that cannot be
 * read — is kept too, with a warning.
 */
export type OrphanSweepPlan = {
  /** Record paths this run writes, so no later sweep treats them as orphans. */
  registerGenerated(params: { paths: string[] }): void;
  /**
   * Record directories this run writes as whole trees.
   *
   * Directory features (skills) know the directory they produce but not every
   * file inside it — `SKILL.md` and its companions are written by the `AiDir`
   * itself. Claiming the tree covers those without each feature having to
   * enumerate them, which matters because deferring the sweeps means a
   * *file* feature's sweep now runs after the skills step has written.
   */
  registerGeneratedTree(params: { paths: string[] }): void;
  /**
   * True when some target in this run wrote, or intends to write, `path`.
   *
   * Compares the path as spelled only, without following links, so a `false`
   * here does not make `path` an orphan. A sweep deciding what to delete asks
   * {@link rejectClaimed} or {@link isGeneratedExactly}, which also compare
   * where the path lands.
   */
  isGenerated(params: { path: string }): boolean;
  /**
   * True when some target in this run wrote, or intends to write, exactly
   * `path` — a tree claim on an ancestor does not count.
   *
   * For a sweep that looks *inside* a claimed tree. {@link isGenerated} answers
   * yes for every path under such a tree, which is the right answer for a sweep
   * deciding whether to delete the tree and useless for one deciding which
   * files within it the run actually wrote.
   */
  isGeneratedExactly(params: { path: string }): Promise<boolean>;
  /** Drop every item this run claims; what remains is a genuine orphan candidate. */
  rejectClaimed<T>(params: { items: T[]; getPath: (item: T) => string }): Promise<T[]>;
  /**
   * Hold a sweep back until every generation step has written its files.
   *
   * `reportDeleted`, read once the sweep has run, names the paths it deleted
   * (or, under `--dry-run`/`--check`, would have deleted), and `reportWritten`
   * the files it rewrote instead. Both are attributed to the feature of the
   * {@link forFeature} view the sweep was deferred through.
   * `reportFailedRemoval` says whether the sweep could not delete a path it
   * decided on (see {@link hasFailedRemoval}).
   */
  defer(params: {
    sweep: () => Promise<boolean>;
    reportDeleted?: () => readonly DeletedPath[];
    reportWritten?: () => SweepWrites;
    reportFailedRemoval?: () => boolean;
  }): void;
  /** Run the deferred sweeps in registration order; true if anything changed. */
  run(): Promise<boolean>;
  /**
   * True once a sweep that already ran could not delete a file or directory it
   * decided on: it warned about it, and the path is not among the deletions
   * {@link getDeletedPathsByFeature} reports.
   */
  hasFailedRemoval(): boolean;
  /**
   * A view of this plan whose deferred sweeps report their deletions under
   * `feature`. Every other method acts on the shared plan unchanged.
   */
  forFeature(feature: string): OrphanSweepPlan;
  /**
   * The paths the sweeps that already ran reported as deleted, keyed by the
   * feature they were deferred under and sorted within each feature, so two
   * previews of the same tree list them identically.
   */
  getDeletedPathsByFeature(): ReadonlyMap<string, readonly DeletedPath[]>;
  /**
   * The files the sweeps that already ran reported as rewritten, keyed by the
   * feature they were deferred under, each listed once and sorted. Their key
   * operations are reported through {@link getKeyOperationsByFeature} with
   * those of the writes.
   */
  getSweepWrittenPathsByFeature(): ReadonlyMap<string, readonly string[]>;
  /**
   * Record the shared-config key operations a write made (or, under
   * `--dry-run`/`--check`, would make), attributed to the feature of the
   * {@link forFeature} view they were recorded through. Kept here, beside the
   * deletions, because both are parts of the run's mutation plan rather than
   * of any one step's summary.
   */
  recordKeyOperations(operations: readonly KeyOperation[]): void;
  /**
   * Record files a write removed instead of writing (or, under
   * `--dry-run`/`--check`, would remove), attributed to the feature of the
   * {@link forFeature} view they were recorded through and reported through
   * {@link getDeletedPathsByFeature} beside the sweeps' deletions.
   */
  recordDeletedPaths(deleted: readonly DeletedPath[]): void;
  /**
   * Record files whose write was refused (see `AiFile.describeWriteRefusal`):
   * left as they are, although they are not what this run would make them.
   * Attributed to the feature of the {@link forFeature} view they were
   * recorded through, like {@link recordDeletedPaths}.
   */
  recordRefusedPaths(paths: readonly string[]): void;
  /**
   * The recorded refused paths, keyed by feature, each listed once and sorted.
   */
  getRefusedPathsByFeature(): ReadonlyMap<string, readonly string[]>;
  /**
   * The recorded key operations, keyed by feature and sorted within each by
   * path and then key path, so two previews of the same tree list them identically.
   */
  getKeyOperationsByFeature(): ReadonlyMap<string, readonly KeyOperation[]>;
};

type DeferredSweep = {
  sweep: () => Promise<boolean>;
  reportDeleted?: () => readonly DeletedPath[];
  reportWritten?: () => SweepWrites;
  reportFailedRemoval?: () => boolean;
  feature?: string;
};

/**
 * Order key operations by path, then key path segment by segment, a key
 * before the keys below it, so two previews of the same tree list them
 * identically.
 */
function compareKeyOperations(a: KeyOperation, b: KeyOperation): number {
  const left = [a.path, ...a.keyPath];
  const right = [b.path, ...b.keyPath];
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const l = left[index]!;
    const r = right[index]!;
    if (l !== r) return l < r ? -1 : 1;
  }
  return left.length - right.length;
}

export function createOrphanSweepPlan({ logger }: { logger?: Logger } = {}): OrphanSweepPlan {
  const generatedPaths = new Set<string>();
  const generatedTrees = new Set<string>();
  const deferredSweeps: DeferredSweep[] = [];
  let failedRemoval = false;
  const deletedPathsByFeature = new Map<string, DeletedPath[]>();
  const sweepWrittenPathsByFeature = new Map<string, string[]>();
  const keyOperationsByFeature = new Map<string, KeyOperation[]>();
  const refusedPathsByFeature = new Map<string, string[]>();
  const addDeletedPaths = (feature: string, deleted: readonly DeletedPath[]): void => {
    if (deleted.length === 0) return;
    const existing = deletedPathsByFeature.get(feature) ?? [];
    existing.push(...deleted);
    deletedPathsByFeature.set(feature, existing);
  };
  const addKeyOperations = (feature: string, operations: readonly KeyOperation[]): void => {
    if (operations.length === 0) return;
    const existing = keyOperationsByFeature.get(feature) ?? [];
    existing.push(...operations);
    keyOperationsByFeature.set(feature, existing);
  };
  const addRefusedPaths = (feature: string, paths: readonly string[]): void => {
    if (paths.length === 0) return;
    refusedPathsByFeature.set(feature, [...(refusedPathsByFeature.get(feature) ?? []), ...paths]);
  };
  // Several sweeps can ask about one path; it is reported once.
  const warnedUnresolvable = new Set<string>();

  // Built on first use and dropped when a claim is added.
  let landingClaims: Promise<{ paths: Set<string>; trees: Set<string> }> | undefined;

  const isInsideTree = ({ path, trees }: { path: string; trees: Set<string> }): boolean => {
    let current = path;
    let parent = dirname(current);
    // `dirname` is its own fixed point at the filesystem root, which ends the walk.
    while (parent !== current) {
      if (trees.has(parent)) return true;
      current = parent;
      parent = dirname(current);
    }
    return false;
  };

  // `null` for a cycle or a link that cannot be read.
  const followLinks = async (path: string): Promise<string | null> => {
    try {
      return await writeLandingPath(path);
    } catch {
      return null;
    }
  };

  const landingsOf = async (paths: Set<string>): Promise<Set<string>> => {
    const landings = await Promise.all([...paths].map((path) => followLinks(path)));
    return new Set(landings.filter((landing): landing is string => landing !== null));
  };

  // Every claim is followed at once, in one unbounded `Promise.all`, on the
  // first candidate that misses lexically: one `lstat` per path segment of
  // every claim. That cost is paid once per run in practice, since every claim
  // is registered before the deferred sweeps start.
  const getLandingClaims = () => {
    landingClaims ??= Promise.all([landingsOf(generatedPaths), landingsOf(generatedTrees)]).then(
      ([paths, trees]) => ({
        paths,
        // The same guard `registerGeneratedTree` applies to the spelled path.
        trees: new Set([...trees].filter((tree) => dirname(tree) !== tree)),
      }),
    );
    return landingClaims;
  };

  const landsOnClaim = async ({ path, exactly }: { path: string; exactly: boolean }) => {
    // A path whose links cannot be followed is kept: not deleting is the safe answer.
    const resolved = resolve(path);
    const landing = await followLinks(resolved);
    if (landing === null) {
      if (!warnedUnresolvable.has(resolved)) {
        warnedUnresolvable.add(resolved);
        logger?.warn(
          `Refusing to sweep ${quoteForLog(resolved)}: its symbolic links cannot be followed ` +
            `(a link cycle or an unreadable directory)`,
        );
      }
      return true;
    }
    const claims = await getLandingClaims();
    return (
      claims.paths.has(landing) ||
      (!exactly && isInsideTree({ path: landing, trees: claims.trees }))
    );
  };

  const plan: OrphanSweepPlan = {
    registerGenerated({ paths }) {
      landingClaims = undefined;
      for (const path of paths) {
        generatedPaths.add(resolve(path));
      }
    },
    registerGeneratedTree({ paths }) {
      landingClaims = undefined;
      for (const path of paths) {
        const resolved = resolve(path);
        generatedPaths.add(resolved);
        // Defense in depth against a tree root that collapsed onto something far
        // broader than one generated directory: claiming a filesystem root would
        // silence every sweep in the run. `AiDir` rejects the names that can
        // collapse that far, so this only ever fires on a future regression —
        // claim the path itself, never the tree.
        if (dirname(resolved) !== resolved) {
          generatedTrees.add(resolved);
        }
      }
    },
    isGenerated({ path }) {
      const resolved = resolve(path);
      return (
        generatedPaths.has(resolved) || isInsideTree({ path: resolved, trees: generatedTrees })
      );
    },
    async isGeneratedExactly({ path }) {
      return generatedPaths.has(resolve(path)) || (await landsOnClaim({ path, exactly: true }));
    },
    async rejectClaimed({ items, getPath }) {
      const claimed = await Promise.all(
        items.map(async (item) => {
          const path = getPath(item);
          return plan.isGenerated({ path }) || (await landsOnClaim({ path, exactly: false }));
        }),
      );
      return items.filter((_, index) => !claimed[index]);
    },
    defer({ sweep, reportDeleted, reportWritten, reportFailedRemoval }) {
      deferredSweeps.push({ sweep, reportDeleted, reportWritten, reportFailedRemoval });
    },
    async run() {
      let hasDiff = false;
      for (const {
        sweep,
        reportDeleted,
        reportWritten,
        reportFailedRemoval,
        feature,
      } of deferredSweeps) {
        if (await sweep()) hasDiff = true;
        if (reportFailedRemoval?.() === true) failedRemoval = true;
        const written = reportWritten?.();
        const refusedPaths = written?.refusedPaths ?? [];
        // A refused write is still a change this run owes.
        if (refusedPaths.length > 0) hasDiff = true;
        if (feature === undefined) continue;
        addDeletedPaths(feature, reportDeleted?.() ?? []);
        addRefusedPaths(feature, refusedPaths);
        if (written !== undefined && written.paths.length > 0) {
          const existing = sweepWrittenPathsByFeature.get(feature) ?? [];
          existing.push(...written.paths);
          sweepWrittenPathsByFeature.set(feature, existing);
        }
        addKeyOperations(feature, written?.keyOperations ?? []);
      }
      deferredSweeps.length = 0;
      return hasDiff;
    },
    hasFailedRemoval() {
      return failedRemoval;
    },
    forFeature(feature) {
      return {
        ...plan,
        defer({ sweep, reportDeleted, reportWritten, reportFailedRemoval }) {
          deferredSweeps.push({
            sweep,
            reportDeleted,
            reportWritten,
            reportFailedRemoval,
            feature,
          });
        },
        recordKeyOperations(operations) {
          addKeyOperations(feature, operations);
        },
        recordDeletedPaths(deleted) {
          addDeletedPaths(feature, deleted);
        },
        recordRefusedPaths(paths) {
          addRefusedPaths(feature, paths);
        },
      };
    },
    // Like a deferred sweep's deletions, operations recorded outside a
    // feature view have no feature to be reported under.
    recordKeyOperations() {},
    recordDeletedPaths() {},
    recordRefusedPaths() {},
    getRefusedPathsByFeature() {
      return new Map(
        [...refusedPathsByFeature].map(([feature, paths]) => [
          feature,
          [...new Set(paths)].toSorted(),
        ]),
      );
    },
    getKeyOperationsByFeature() {
      return new Map(
        [...keyOperationsByFeature].map(([feature, operations]) => {
          // JSON-encoded so no key name can make two key paths collide.
          const unique = new Map(
            operations.map((op) => [JSON.stringify([op.path, ...op.keyPath]), op] as const),
          );
          return [feature, [...unique.values()].toSorted(compareKeyOperations)];
        }),
      );
    },
    getSweepWrittenPathsByFeature() {
      return new Map(
        [...sweepWrittenPathsByFeature].map(([feature, paths]) => [
          feature,
          [...new Set(paths)].toSorted(),
        ]),
      );
    },
    getDeletedPathsByFeature() {
      return new Map(
        [...deletedPathsByFeature].map(([feature, deleted]) => {
          // Keyed path-first so the sort below orders by path, independent of locale.
          const unique = new Map(deleted.map((entry) => [`${entry.path}\0${entry.kind}`, entry]));
          return [feature, [...unique.keys()].toSorted().map((key) => unique.get(key)!)];
        }),
      );
    },
  };

  return plan;
}
