import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { subset, validRange } from "semver";
import { describe, expect, it } from "vite-plus/test";

// Every Node.js version rulesync declares as supported must also be supported
// by each of its runtime dependencies, direct or transitive; otherwise
// installing rulesync on such a version prints an engine warning, and fails
// outright with `engine-strict`. The installed copies are read (not the
// registry), so this checks exactly the versions the lockfile pins.

type PackageJson = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  engines?: { node?: string };
};

const rootDir = join(import.meta.dirname, "..");

function readPackageJson(dir: string): PackageJson {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
}

const rootPackage = readPackageJson(rootDir);
const ownRange = rootPackage.engines?.node ?? "";

/**
 * The directory `name` resolves to from `fromDir`, the way Node.js looks a
 * package up: in `node_modules` of `fromDir` and of each of its ancestors.
 * The real path is returned, so a package pnpm links into several parents is
 * one package, and its own dependencies are looked up beside it in pnpm's
 * store.
 */
function resolvePackageDir(fromDir: string, name: string): string | undefined {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) {
      return realpathSync(candidate);
    }
    if (dirname(dir) === dir) {
      return undefined;
    }
  }
}

type InstalledDependency = { name: string; via: string; range: string | undefined };

/**
 * Every package in rulesync's production dependency tree, each once, reached
 * from its parent's directory. An optional dependency that is not installed
 * (one for another platform) is skipped; a missing regular one is reported.
 */
function collectProductionDependencies(): {
  dependencies: InstalledDependency[];
  missing: string[];
} {
  const seen = new Set<string>();
  const dependencies: InstalledDependency[] = [];
  const missing: string[] = [];
  const queue: { dir: string; pkg: PackageJson; label: string }[] = [
    { dir: realpathSync(rootDir), pkg: rootPackage, label: "rulesync" },
  ];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { dir, pkg, label } = next;
    const optional = pkg.optionalDependencies ?? {};
    const names = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(optional)]);
    for (const name of names) {
      const dependencyDir = resolvePackageDir(dir, name);
      if (dependencyDir === undefined) {
        if (!(name in optional)) missing.push(`${name} (required by ${label})`);
        continue;
      }
      if (seen.has(dependencyDir)) continue;
      seen.add(dependencyDir);
      const dependency = readPackageJson(dependencyDir);
      const dependencyLabel = `${dependency.name ?? name}@${dependency.version ?? "?"}`;
      dependencies.push({ name: dependencyLabel, via: label, range: dependency.engines?.node });
      queue.push({ dir: dependencyDir, pkg: dependency, label: dependencyLabel });
    }
  }
  return { dependencies, missing };
}

const productionTree = collectProductionDependencies();
const dependencyRanges = productionTree.dependencies.filter(
  (dependency): dependency is InstalledDependency & { range: string } =>
    dependency.range !== undefined,
);

describe("engines.node", () => {
  it("is a valid semver range", () => {
    expect(rootPackage.engines?.node).toBeDefined();
    expect(validRange(ownRange)).not.toBeNull();
  });

  it("walks every production dependency, transitive ones included", () => {
    expect(productionTree.missing).toEqual([]);
    const directCount = Object.keys(rootPackage.dependencies ?? {}).length;
    expect(productionTree.dependencies.filter(({ via }) => via === "rulesync")).toHaveLength(
      directCount,
    );
    // Past the first level: the direct dependencies have dependencies of their own.
    expect(productionTree.dependencies.length).toBeGreaterThan(directCount);
  });

  it.each(dependencyRanges)(
    "is within the range $name supports ($range, required by $via)",
    ({ range }) => {
      expect(subset(ownRange, range)).toBe(true);
    },
  );

  // The installation docs state the range verbatim, so they go stale silently
  // when `engines.node` changes without them.
  it.each(["README.md", join("docs", "getting-started", "installation.md")])(
    "is stated verbatim in %s",
    (file) => {
      expect(readFileSync(join(rootDir, file), "utf8")).toContain(ownRange);
    },
  );
});
