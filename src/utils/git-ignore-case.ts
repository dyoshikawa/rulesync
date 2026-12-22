import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { matchesWildmatch, parseWildmatch, toByteNames, toByteString } from "./gitignore-rules.js";
import { readRegularFileSync } from "./regular-file.js";

/** How deep includes may nest, as in Git. */
const MAX_INCLUDE_DEPTH = 10;

/** Most files the includes of one config are followed to; one normally has none or a few. */
const MAX_INCLUDED_FILES = 100;

/**
 * Whether Git compares the ignore rules of the repository holding `directory`
 * without regard to case.
 *
 * That is `core.ignoreCase` in the repository's own config, which `git init`
 * turns on for a case-insensitive file system, and in the files that config
 * includes. Where there is no config to read the answer is yes: the folder may
 * well sit on such a file system. The same goes for a config whose includes
 * are too many to follow.
 *
 * @see https://git-scm.com/docs/git-config
 */
export function gitIgnoresCase(directory: string): boolean {
  const gitDirectory = findGitDirectory(realPathOf(directory));
  const configPath =
    gitDirectory === undefined ? undefined : join(commonGitDirectory(gitDirectory), "config");
  const content = configPath === undefined ? undefined : readTextFile(configPath);
  if (gitDirectory === undefined || configPath === undefined || content === undefined) {
    return true;
  }
  const budget = { files: MAX_INCLUDED_FILES, isExceeded: false };
  const ignoresCase = readIgnoreCase({ content, configPath, gitDirectory, including: [], budget });
  return budget.isExceeded || ignoresCase;
}

function realPathOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function readTextFile(filePath: string): string | undefined {
  try {
    return readRegularFileSync(filePath);
  } catch {
    return undefined;
  }
}

/**
 * The Git directory of the closest repository at or above `directory`: its
 * `.git`, or the directory a `.git` file names in a worktree or a submodule.
 */
function findGitDirectory(directory: string): string | undefined {
  for (let current = directory; ; current = dirname(current)) {
    const dotGit = join(current, ".git");
    if (isDirectory(dotGit)) {
      return dotGit;
    }
    const pointer = readTextFile(dotGit);
    if (pointer !== undefined) {
      const target = /^gitdir:\s*(.+)$/is.exec(pointer.trimEnd())?.[1];
      return target === undefined ? undefined : resolve(current, target);
    }
    if (dirname(current) === current) {
      return undefined;
    }
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Where the config lives: a linked worktree shares its main repository's. */
function commonGitDirectory(gitDirectory: string): string {
  const common = readTextFile(join(gitDirectory, "commondir"))?.trim();
  return common ? resolve(gitDirectory, common) : gitDirectory;
}

/** `core.ignoreCase` after reading one config file, given its value before. */
function readIgnoreCase({
  content,
  configPath,
  gitDirectory,
  including,
  budget,
  before = false,
}: {
  content: string;
  configPath: string;
  gitDirectory: string;
  /** The files whose includes led here, which are not followed in a circle. */
  including: readonly string[];
  budget: { files: number; isExceeded: boolean };
  before?: boolean;
}): boolean {
  let ignoresCase = before;
  for (const { section, subsection, key, value } of parseConfig(content)) {
    if (section === "core" && subsection === undefined && key === "ignorecase") {
      // A key without a value is true. Anything Git would not read as true is
      // taken for false.
      ignoresCase = value === undefined || /^(?:true|yes|on|1)$/i.test(value);
      continue;
    }
    const isIncluded =
      key === "path" &&
      ((section === "include" && subsection === undefined) ||
        (section === "includeif" &&
          subsection !== undefined &&
          matchesGitDirectory({ condition: subsection, configPath, gitDirectory })));
    if (!isIncluded || !value || including.length >= MAX_INCLUDE_DEPTH) {
      continue;
    }
    const includedPath = resolve(dirname(configPath), expandHome(value));
    if (includedPath === configPath || including.includes(includedPath)) {
      continue;
    }
    if (budget.files === 0) {
      budget.isExceeded = true;
      return ignoresCase;
    }
    budget.files -= 1;
    const included = readTextFile(includedPath);
    if (included !== undefined) {
      ignoresCase = readIgnoreCase({
        content: included,
        configPath: includedPath,
        gitDirectory,
        including: [...including, configPath],
        budget,
        before: ignoresCase,
      });
    }
  }
  return ignoresCase;
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? homedir() + path.slice(1) : path;
}

/** Whether an `[includeIf "gitdir:..."]` condition names this repository. */
function matchesGitDirectory({
  condition,
  configPath,
  gitDirectory,
}: {
  condition: string;
  configPath: string;
  gitDirectory: string;
}): boolean {
  const [, foldsCase, spelled] = /^gitdir(\/i)?:(.*)$/s.exec(condition) ?? [];
  if (spelled === undefined) {
    return false;
  }
  let pattern = toPosix(expandHome(spelled.replaceAll(/\\(.)/gs, "$1")));
  if (pattern.startsWith("./")) {
    // The directory is a path, not a pattern: a `[` in it stands for itself.
    pattern =
      toPosix(dirname(realPathOf(configPath))).replaceAll(/[\\*?[]/g, "\\$&") + pattern.slice(1);
  }
  if (!isAbsolute(pattern)) {
    pattern = `**/${pattern}`;
  }
  if (pattern.endsWith("/")) {
    pattern = `${pattern}**`;
  }
  const ignoreCase = foldsCase !== undefined;
  const segments = parseWildmatch(toByteString(pattern), ignoreCase);
  return (
    segments !== undefined &&
    [gitDirectory, realPathOf(gitDirectory)].some((path) =>
      matchesWildmatch(segments, toByteNames(toPosix(path), ignoreCase)),
    )
  );
}

function toPosix(path: string): string {
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

type ConfigEntry = {
  section: string;
  /** As written, with its backslash escapes. */
  subsection: string | undefined;
  key: string;
  /** `undefined` for a key without `=`. */
  value: string | undefined;
};

/** The entries of a Git config file, skipping what cannot be read as one. */
function parseConfig(content: string): ConfigEntry[] {
  const entries: ConfigEntry[] = [];
  let section = "";
  let subsection: string | undefined;
  for (const line of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    let rest = line.trim();
    if (rest.startsWith("[")) {
      const header = /^\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(rest);
      section = header?.[1]?.toLowerCase() ?? "";
      subsection = header?.[2];
      rest = header === null ? "" : rest.slice(header[0].length).trim();
    }
    const entry = /^([A-Za-z][\w-]*)\s*(?:=\s*(.*)|[#;].*)?$/.exec(rest);
    if (entry?.[1] !== undefined) {
      entries.push({
        section,
        subsection,
        key: entry[1].toLowerCase(),
        value: entry[2] === undefined ? undefined : parseConfigValue(entry[2]),
      });
    }
  }
  return entries;
}

const ESCAPED_CHARACTERS: ReadonlyMap<string, string> = new Map([
  ["b", "\b"],
  ["n", "\n"],
  ["t", "\t"],
]);

/** Unquote a value and drop the comment and the spaces after it. */
function parseConfigValue(text: string): string {
  let value = "";
  let kept = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (character === '"') {
      quoted = !quoted;
      kept = value.length;
    } else if (character === "\\") {
      index += 1;
      const escaped = text[index] ?? "\\";
      value += ESCAPED_CHARACTERS.get(escaped) ?? escaped;
      kept = value.length;
    } else if (!quoted && (character === "#" || character === ";")) {
      break;
    } else if (quoted || (character !== " " && character !== "\t")) {
      value += character;
      kept = value.length;
    } else if (value !== "") {
      // Kept only if something follows.
      value += character;
    }
  }
  return value.slice(0, kept);
}
