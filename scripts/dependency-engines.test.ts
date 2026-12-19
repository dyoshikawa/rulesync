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

const dependencyRanges = Object.keys(rootPackage.dependencies ?? {}).map((name) => ({
  name,
  range: readPackageJson(join(rootDir, "node_modules", name)).engines?.node,
}));

describe("engines.node", () => {
  it("is a valid semver range", () => {
    expect(validRange(ownRange)).not.toBeNull();
  });

  it.each(dependencyRanges.filter((dependency) => dependency.range !== undefined))(
    "is within the range $name supports ($range)",
    ({ range }) => {
      expect(subset(ownRange, range ?? "")).toBe(true);
    },
  );
});
