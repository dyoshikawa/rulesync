import { readFileSync } from "node:fs";
import { join } from "node:path";

import { subset, validRange } from "semver";
import { describe, expect, it } from "vite-plus/test";

// Every Node.js version rulesync declares as supported must also be supported
// by each of its runtime dependencies; otherwise installing rulesync on such a
// version prints an engine warning, and fails outright with `engine-strict`.
// The installed copy is read (not the registry), so this checks exactly the
// versions the lockfile pins.

type PackageJson = {
  dependencies?: Record<string, string>;
  engines?: { node?: string };
};

const rootDir = join(import.meta.dirname, "..");

function readPackageJson(dir: string): PackageJson {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
}

const rootPackage = readPackageJson(rootDir);
const ownRange = rootPackage.engines?.node ?? "";

const dependencyRanges = Object.keys(rootPackage.dependencies ?? {})
  .map((name) => ({
    name,
    range: readPackageJson(join(rootDir, "node_modules", name)).engines?.node,
  }))
  .filter((dependency): dependency is { name: string; range: string } => {
    return dependency.range !== undefined;
  });

describe("engines.node", () => {
  it("is a valid semver range", () => {
    expect(rootPackage.engines?.node).toBeDefined();
    expect(validRange(ownRange)).not.toBeNull();
  });

  it.each(dependencyRanges)("is within the range $name supports ($range)", ({ range }) => {
    expect(subset(ownRange, range)).toBe(true);
  });

  // The installation docs state the range verbatim, so they go stale silently
  // when `engines.node` changes without them.
  it.each(["README.md", join("docs", "getting-started", "installation.md")])(
    "is stated verbatim in %s",
    (file) => {
      expect(readFileSync(join(rootDir, file), "utf8")).toContain(ownRange);
    },
  );
});
