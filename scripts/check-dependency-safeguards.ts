import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Checks what protects the installation of the dependencies, as nothing else would
// notice if it went missing: Bun installs without these settings just as well, and
// `bun ci` takes any URL from bun.lock as long as the hash beside it matches.
//
// With `--base <commit>` it also looks up when the packages that bun.lock did not
// have there were published: Bun applies `minimumReleaseAge` when it picks a
// version, and never to one that the lockfile already holds.
//
// CI runs this before it installs anything, so it imports nothing from
// `node_modules`.

const REGISTRY = "https://npm.flatt.tech/";
const MIN_RELEASE_AGE_SECONDS = 24 * 60 * 60;
const CONCURRENT_REQUESTS = 16;

export type DependencyFiles = {
  bunfig: string;
  npmrc: string;
  packageJson: string;
  lockfile: string;
};

/** What is wrong with the files, one sentence each; empty when nothing is. */
export function findSafeguardProblems(files: DependencyFiles): string[] {
  const install = readInstallSettings(files.bunfig);
  const lockfile = parseLockfile(files.lockfile);
  const problems: string[] = [];

  if (!(Number(install.get("minimumReleaseAge")) >= MIN_RELEASE_AGE_SECONDS)) {
    problems.push(
      `bunfig.toml: install.minimumReleaseAge must be at least ${MIN_RELEASE_AGE_SECONDS} (seconds).`,
    );
  }
  if (install.get("linker") !== '"isolated"') {
    problems.push('bunfig.toml: install.linker must be "isolated".');
  }
  if (install.has("registry") || !files.npmrc.split(/\r?\n/).includes(`registry=${REGISTRY}`)) {
    problems.push(`The registry must be ${REGISTRY}, set in .npmrc only.`);
  }
  const manifest = JSON.parse(files.packageJson) as { trustedDependencies?: unknown };
  // Without the field, Bun runs the install scripts of a list of its own. The
  // lockfile only repeats it, and older versions of Bun leave an empty list out.
  for (const [file, trusted] of [
    ["package.json", manifest.trustedDependencies],
    ["bun.lock", lockfile.trustedDependencies ?? []],
  ] as const) {
    if (!Array.isArray(trusted) || trusted.length > 0) {
      problems.push(`${file}: trustedDependencies must be an empty list.`);
    }
  }
  for (const [key, entry] of Object.entries(lockfile.packages)) {
    const problem = findEntryProblem(entry);
    if (problem !== undefined) problems.push(`bun.lock: ${key} ${problem}.`);
  }
  return problems;
}

/** The raw values of the `[install]` table, which holds only plain `key = value` lines. */
function readInstallSettings(toml: string): Map<string, string> {
  const settings = new Map<string, string>();
  let table = "";
  for (const line of toml.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) table = header[1]!.trim();
    const setting = /^\s*([\w-]+)\s*=\s*([^#]+)/.exec(line);
    if (setting && table === "install") settings.set(setting[1]!, setting[2]!.trim());
  }
  return settings;
}

type Lockfile = { trustedDependencies?: unknown; packages: Record<string, unknown> };

/** bun.lock is JSON with trailing commas. */
function parseLockfile(text: string): Lockfile {
  return JSON.parse(text.replaceAll(/,(\s*[}\]])/g, "$1")) as Lockfile;
}

type LockedPackage = { name: string; version: string };

/** The package an entry of bun.lock stands for; `undefined` when it is not from a registry. */
function lockedPackageOf(entry: unknown): LockedPackage | undefined {
  const spec = Array.isArray(entry) ? String(entry[0]) : "";
  const [, name, version] = /^((?:@[^/@]+\/)?[^/@]+)@([^:/]+)$/.exec(spec) ?? [];
  return name === undefined || version === undefined ? undefined : { name, version };
}

/** An entry for a package from a registry is `[name@version, URL, metadata, hash]`. */
function findEntryProblem(entry: unknown): string | undefined {
  const locked = lockedPackageOf(entry);
  if (locked === undefined) return "does not come from the registry";
  const { name, version } = locked;
  const [, url, , integrity] = entry as unknown[];
  const expectedUrl = `${REGISTRY}${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
  if (url !== expectedUrl) return `is downloaded from ${String(url)}, not from ${expectedUrl}`;
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(String(integrity))) return "has no SHA-512 hash";
  return undefined;
}

/** When each version of a package was published, as the registry tells. */
type PublishTimes = (name: string) => Promise<Record<string, string>>;

/** The packages that `lockfile` has and `baseLockfile` has not, if they are too new or of unknown age. */
export async function findYoungPackages({
  lockfile,
  baseLockfile,
  publishTimes,
  now = Date.now(),
}: {
  lockfile: string;
  baseLockfile: string | undefined;
  publishTimes: PublishTimes;
  now?: number;
}): Promise<string[]> {
  const known = new Set(lockedSpecs(baseLockfile));
  const versionsByName = new Map<string, string[]>();
  for (const spec of new Set(lockedSpecs(lockfile))) {
    if (known.has(spec)) continue;
    const at = spec.lastIndexOf("@");
    const name = spec.slice(0, at);
    versionsByName.set(name, [...(versionsByName.get(name) ?? []), spec.slice(at + 1)]);
  }

  const problems: string[] = [];
  const pending = [...versionsByName];
  const lookUp = async (): Promise<void> => {
    for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
      const [name, versions] = next;
      const times = await publishTimes(name);
      for (const version of versions) {
        const age = now - Date.parse(times[version] ?? "");
        // Also true for an unknown time, which gives `NaN`.
        if (!(age >= MIN_RELEASE_AGE_SECONDS * 1000)) {
          problems.push(
            `bun.lock: ${name}@${version} was published less than a day ago, or at an unknown time (${times[version] ?? "none"}).`,
          );
        }
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENT_REQUESTS }, lookUp));
  return problems.toSorted();
}

function lockedSpecs(lockfile: string | undefined): string[] {
  if (lockfile === undefined) return [];
  return Object.values(parseLockfile(lockfile).packages).flatMap((entry) => {
    const locked = lockedPackageOf(entry);
    return locked === undefined ? [] : [`${locked.name}@${locked.version}`];
  });
}

async function fetchPublishTimes(name: string): Promise<Record<string, string>> {
  const response = await fetch(`${REGISTRY}${name.replace("/", "%2F")}`);
  if (!response.ok) throw new Error(`The registry answered ${response.status} for ${name}.`);
  return ((await response.json()) as { time?: Record<string, string> }).time ?? {};
}

export function readDependencyFiles(rootDir: string): DependencyFiles {
  const read = (name: string) => readFileSync(join(rootDir, name), "utf8");
  return {
    bunfig: read("bunfig.toml"),
    npmrc: read(".npmrc"),
    packageJson: read("package.json"),
    lockfile: read("bun.lock"),
  };
}

/** bun.lock as of `commit`; `undefined` when it had none. */
function lockfileAt(rootDir: string, commit: string): string | undefined {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: rootDir, encoding: "utf8", maxBuffer: 64 * 1024 ** 2 });
  const tracked = git("ls-tree", "--name-only", commit, "--", "bun.lock").trim() !== "";
  return tracked ? git("show", `${commit}:bun.lock`) : undefined;
}

if (import.meta.main) {
  const rootDir = join(import.meta.dirname, "..");
  const files = readDependencyFiles(rootDir);
  const problems = findSafeguardProblems(files);
  const [flag, base] = process.argv.slice(2);
  if (flag === "--base" && base !== undefined) {
    problems.push(
      ...(await findYoungPackages({
        lockfile: files.lockfile,
        baseLockfile: lockfileAt(rootDir, base),
        publishTimes: fetchPublishTimes,
      })),
    );
  }
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length > 0) process.exitCode = 1;
}
