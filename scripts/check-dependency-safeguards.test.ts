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
    ["in another table", "[install]", "[test]"],
  ])("reports a minimum release age that is %s", (_what, search, replacement) => {
    expect(problemsAfter("bunfig", search, replacement).join("\n")).toContain("minimumReleaseAge");
  });

  it("reports the hoisted linker", () => {
    expect(problemsAfter("bunfig", '"isolated"', '"hoisted"')).toEqual([
      expect.stringContaining("install.linker"),
    ]);
  });

  it.each([
    ["a registry", '[install]\nregistry = "https://registry.example/"'],
    ["a quoted registry", '[install]\n"registry" = "https://registry.example/"'],
    ["a registry in a table", '[install.registry]\nurl = "https://registry.example/"\n\n[install]'],
    ["a registry in a dotted key", 'install.registry = "https://registry.example/"\n\n[install]'],
    ["a registry for a scope", '[install.scopes]\na = "https://registry.example/"\n\n[install]'],
    ["exceptions from the age", '[install]\nminimumReleaseAgeExcludes = ["commander"]'],
  ])("reports %s in bunfig.toml", (_what, replacement) => {
    expect(problemsAfter("bunfig", "[install]", replacement)).toEqual([
      expect.stringMatching(/^bunfig\.toml: install must not set /),
    ]);
  });

  it.each([
    ["another registry", "npm.flatt.tech", "registry.example"],
    ["a second registry", /$/, "\nregistry=https://registry.example/"],
    ["a registry for a scope", /$/, "\n@a:registry=https://registry.example/"],
    ["inexact versions", "save-exact=true", "save-exact=false"],
  ])("reports %s in .npmrc", (_what, search, replacement) => {
    expect(problemsAfter("npmrc", search, replacement)).toEqual([
      expect.stringContaining(".npmrc must hold"),
    ]);
  });

  it("needs an empty list of trusted dependencies in package.json", () => {
    const problem = [expect.stringContaining("package.json: trustedDependencies must be an empty")];
    expect(problemsAfter("packageJson", '"trustedDependencies"', '"other"')).toEqual(problem);
    expect(
      problemsAfter(
        "packageJson",
        '"trustedDependencies": []',
        '"trustedDependencies": ["esbuild"]',
      ),
    ).toEqual(problem);
  });

  it("accepts no other list in bun.lock, which may leave the empty one out", () => {
    // The Bun that Dependabot runs leaves it out, so either may be in the repository.
    const without = files.lockfile.replace(/\s*"trustedDependencies": \[[^\]]*\],/, "");
    const problemsWith = (list: string) =>
      findSafeguardProblems({
        ...files,
        lockfile: without.replace(/^\{/, `{ "trustedDependencies": ${list},`),
      });

    expect(findSafeguardProblems({ ...files, lockfile: without })).toEqual([]);
    expect(problemsWith("[]")).toEqual([]);
    expect(problemsWith('["esbuild"]')).toEqual([
      expect.stringContaining("bun.lock: trustedDependencies must be an empty"),
    ]);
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

  it("reports a package under the name of another one", () => {
    expect(
      problemsAfter(
        "lockfile",
        /"commander@([\d.]+)", "https:\/\/npm\.flatt\.tech\/commander\/-\/commander-/,
        '"other@$1", "https://npm.flatt.tech/other/-/other-',
      ),
    ).toEqual([expect.stringContaining("commander stands for another package, other")]);
  });

  // Bun reads the first of two equal keys, `JSON.parse()` the last.
  it.each([
    ["the packages", "lockfile", /\}\s*$/, ', "packages": {} }'],
    ["the packages, escaped", "lockfile", /\}\s*$/, ', "package\\u0073": {} }'],
    ["trusted dependencies", "packageJson", /^\{/, '{ "trustedDependencies": ["esbuild"],'],
  ] as const)("refuses a file that repeats %s", (_what, file, search, replacement) => {
    expect(() => problemsAfter(file, search, replacement)).toThrow(/repeats a key/);
  });

  it.each([
    ["a multi-line string", 'a = """\n[install]'],
    [
      "an escaped table name",
      '["instal\\u006c".registry]\nurl = "https://registry.example/"\n\n[install]',
    ],
  ])("reports %s in bunfig.toml", (_what, replacement) => {
    expect(problemsAfter("bunfig", "[install]", replacement).join("\n")).toContain("could hide");
  });

  it("reports an unscoped package under the name of a scoped one", () => {
    expect(
      problemsAfter(
        "lockfile",
        /"@types\/semver@([\d.]+)", "https:\/\/npm\.flatt\.tech\/@types\/semver\//,
        '"semver@$1", "https://npm.flatt.tech/semver/',
      ),
    ).toEqual([expect.stringContaining("@types/semver stands for another package, semver")]);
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
    `{ "packages": { ${specs.map((spec, index) => `"p${index}": ["${spec}", "", {}, ""],`).join("\n")} }, }`;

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
