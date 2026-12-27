import { join } from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  type DependencyFiles,
  findSafeguardProblems,
  findYoungPackages,
  readDependencyFiles,
} from "./check-dependency-safeguards.js";

const files = readDependencyFiles(join(import.meta.dirname, ".."));

/** The problems found once `search` is replaced in one of the files. */
function problemsAfter(file: keyof DependencyFiles, search: string | RegExp, replacement: string) {
  const changed = files[file].replace(search, replacement);
  expect(changed).not.toBe(files[file]);
  return findSafeguardProblems({ ...files, [file]: changed });
}

const COMMANDER_URL = /https:\/\/npm\.flatt\.tech\/commander\/-\/(commander-[\d.]+\.tgz)/;

describe("findSafeguardProblems", () => {
  it("finds nothing in this repository", () => {
    expect(findSafeguardProblems(files)).toEqual([]);
  });

  it.each([
    ["missing", /minimumReleaseAge.*\n/, ""],
    ["in minutes", /minimumReleaseAge = \d+/, "minimumReleaseAge = 1440"],
    ["in another table", "[install]", "[install.scopes]"],
  ])("reports a minimum release age that is %s", (_what, search, replacement) => {
    expect(problemsAfter("bunfig", search, replacement).join("\n")).toContain("minimumReleaseAge");
  });

  it("reports the hoisted linker", () => {
    expect(problemsAfter("bunfig", '"isolated"', '"hoisted"')).toEqual([
      expect.stringContaining("install.linker"),
    ]);
  });

  it("reports another registry", () => {
    const problem = [expect.stringContaining("registry must be")];
    expect(problemsAfter("npmrc", "npm.flatt.tech", "registry.example")).toEqual(problem);
    expect(
      problemsAfter("bunfig", "[install]", '[install]\nregistry = "https://registry.example/"'),
    ).toEqual(problem);
  });

  it.each(["packageJson", "lockfile"] as const)("reports trusted dependencies in %s", (file) => {
    expect(
      problemsAfter(
        file,
        /"trustedDependencies": \[[^\]]*\]/,
        '"trustedDependencies": ["esbuild"]',
      ),
    ).toEqual([expect.stringContaining("trustedDependencies must be an empty list")]);
  });

  it("needs the empty list of trusted dependencies in package.json, not in bun.lock", () => {
    expect(problemsAfter("packageJson", '"trustedDependencies"', '"other"')).toHaveLength(1);
    // As written by the Bun that Dependabot runs.
    expect(problemsAfter("lockfile", '"trustedDependencies"', '"other"')).toEqual([]);
  });

  it.each([
    ["another host", "https://registry.example/commander/-/$1"],
    ["another package", "https://npm.flatt.tech/other/-/$1"],
    ["the default registry, which bun.lock leaves empty", ""],
  ])("reports a package that is downloaded from %s", (_what, url) => {
    expect(problemsAfter("lockfile", COMMANDER_URL, url)).toEqual([
      expect.stringMatching(/^bun\.lock: \S*commander is downloaded from/),
    ]);
  });

  it("reports a package from outside a registry, and one without a hash", () => {
    expect(problemsAfter("lockfile", /"commander@[\d.]+", /, '"commander@github:a/b#c", ')).toEqual(
      [expect.stringContaining("does not come from the registry")],
    );
    expect(problemsAfter("lockfile", /(\["commander@[^\n]*")sha512-[^"]+"/, '$1"')).toEqual([
      expect.stringContaining("has no SHA-512 hash"),
    ]);
  });
});

describe("findYoungPackages", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const lock = (...specs: string[]) =>
    `{ "packages": { ${specs.map((spec, index) => `"${index}": ["${spec}", "", {}, ""],`).join("\n")} }, }`;

  it("reports packages new to the lockfile that are less than a day old, or of unknown age", async () => {
    const asked: string[] = [];
    const times: Record<string, Record<string, string>> = {
      old: { "2.0.0": "2026-01-09T11:59:59Z" },
      "@scope/young": { "1.0.0": "2025-01-01T00:00:00Z", "1.1.0": "2026-01-09T12:00:01Z" },
    };
    const problems = await findYoungPackages({
      lockfile: lock(
        "kept@1.0.0",
        "old@2.0.0",
        "@scope/young@1.1.0",
        "@scope/young@1.0.0",
        "odd@3.0.0",
      ),
      baseLockfile: lock("kept@1.0.0", "old@1.0.0"),
      publishTimes: async (name) => {
        asked.push(name);
        return times[name] ?? {};
      },
      now,
    });

    expect(problems).toEqual([
      expect.stringContaining("@scope/young@1.1.0 was published"),
      expect.stringContaining("odd@3.0.0 was published"),
    ]);
    expect(asked.toSorted()).toEqual(["@scope/young", "odd", "old"]);
  });

  it("asks for nothing when no package changed, and for all of them without a base", async () => {
    const publishTimes = vi.fn(async () => ({ "1.0.0": "2025-01-01T00:00:00Z" }));
    const lockfile = lock("a@1.0.0", "b@1.0.0");

    expect(await findYoungPackages({ lockfile, baseLockfile: lockfile, publishTimes })).toEqual([]);
    expect(publishTimes).not.toHaveBeenCalled();
    expect(await findYoungPackages({ lockfile, baseLockfile: undefined, publishTimes })).toEqual(
      [],
    );
    expect(publishTimes).toHaveBeenCalledTimes(2);
  });
});
