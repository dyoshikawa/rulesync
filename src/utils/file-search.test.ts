import { chmodSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { globbySync, isIgnoredByIgnoreFilesSync } from "globby";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import { LINKED_WALK_LIMITS, readGitignoreFiles, searchFiles } from "./file-search.js";
import { toByteString } from "./gitignore-rules.js";

const isWindows = process.platform === "win32";
const canLock = !isWindows && process.getuid?.() !== 0;

type SearchOptions = Partial<Omit<Parameters<typeof searchFiles>[0], "patterns" | "cwd">>;

function search(cwd: string, patterns: string | string[], options: SearchOptions = {}): string[] {
  const found = searchFiles({
    patterns: [patterns].flat(),
    cwd,
    type: "all",
    followSymbolicLinks: true,
    suppressErrors: false,
    skipDirectory: undefined,
    ...options,
  });
  return [...found].map((path) => toRelative(cwd, path)).toSorted();
}

function toRelative(root: string, path: string): string {
  return path.slice(resolve(root).length + 1).replaceAll("\\", isWindows ? "/" : "\\");
}

describe("file-search", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  function write(path: string, content = ""): void {
    mkdirSync(dirname(join(testDir, path)), { recursive: true });
    writeFileSync(join(testDir, path), content);
  }

  describe("searchFiles", () => {
    it("should return absolute paths separated by `/` on every platform", () => {
      write("d/a.md");
      const found = searchFiles({
        patterns: ["**/*.md"],
        cwd: testDir,
        type: "file",
        followSymbolicLinks: true,
        suppressErrors: false,
        skipDirectory: undefined,
      });
      expect([...found]).toEqual([
        join(testDir, "d", "a.md").replaceAll("\\", isWindows ? "/" : "\\"),
      ]);
    });

    it.skipIf(isWindows)("should report `/` for the Windows separator", () => {
      // On Linux and macOS a backslash is part of a name, so one in a name
      // shows what happens to the separator on Windows.
      write("d\\a.md");
      expect(search(testDir, "*.md")).toEqual(["d\\a.md"]);
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      try {
        expect(search(testDir, "*.md")).toEqual(["d/a.md"]);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("should find the contents of a directory named like the pattern", () => {
      write("AGENTS.md/a.txt");
      write("AGENTS.md/d/b.txt");
      write("d/AGENTS.md/c.txt");
      expect(search(testDir, "AGENTS.md", { type: "file" })).toEqual([
        "AGENTS.md/a.txt",
        "AGENTS.md/d/b.txt",
      ]);
      expect(search(testDir, "**/AGENTS.md", { type: "file" })).toEqual([]);
      expect(search(testDir, "**/d", { type: "file" })).toEqual([
        "AGENTS.md/d/b.txt",
        "d/AGENTS.md/c.txt",
      ]);
    });

    it("should not read a directory an exclusion names, but search one it only leaves out", () => {
      write("dist/a.txt");
      write("d.md/a.txt");
      const asked: string[] = [];
      const skipDirectory = (path: string): boolean => {
        asked.push(basename(path));
        return false;
      };
      expect(search(testDir, "**/*.txt", { ignore: ["dist/**", "*.md"], skipDirectory })).toEqual([
        "d.md/a.txt",
      ]);
      expect(asked).toEqual([basename(testDir), "d.md"]);
    });

    it("should prune dot directories under `**` when `dot` is false", () => {
      write(".git/objects/00/AGENTS.md");
      write(".build/checkouts/dep/AGENTS.md");
      write(".build/checkouts/dep/.trae/rules/nested.md");
      write("packages/api/AGENTS.md");
      write("packages/api/.trae/rules/sub.md");
      write("packages/api/.trae/rules/.hidden/ignored.md");

      const askedForAgents: string[] = [];
      expect(
        search(testDir, "**/AGENTS.md", {
          type: "file",
          skipDirectory: (path) => {
            askedForAgents.push(toRelative(testDir, path) || ".");
            return false;
          },
        }),
      ).toEqual(["packages/api/AGENTS.md"]);
      expect(askedForAgents.toSorted()).toEqual([".", "packages", "packages/api"]);

      const askedForTrae: string[] = [];
      expect(
        search(testDir, "**/.trae/rules/**/*.md", {
          type: "file",
          skipDirectory: (path) => {
            askedForTrae.push(toRelative(testDir, path) || ".");
            return false;
          },
        }),
      ).toEqual(["packages/api/.trae/rules/sub.md"]);
      expect(askedForTrae.toSorted()).toEqual([
        ".",
        "packages",
        "packages/api",
        "packages/api/.trae",
        "packages/api/.trae/rules",
      ]);
    });

    it("should prune directories matched by trailing-wildcard exclusions on entry", () => {
      write("dist-a/sub/a.txt");
      write(".hidden/sub/a.txt");
      write("src/a.txt");
      const asked: string[] = [];
      expect(
        search(testDir, "**/*.txt", {
          dot: true,
          ignore: ["dist*/**", "**/.*/**"],
          skipDirectory: (path) => {
            asked.push(basename(path));
            return false;
          },
        }),
      ).toEqual(["src/a.txt"]);
      expect(asked).toEqual([basename(testDir), "src"]);
    });

    it("should apply an exclusion to hidden entries", () => {
      write(".git/a.md");
      write("d/.x/node_modules/a.md");
      expect(search(testDir, ".git/*.md", { ignore: ["**/.*/**"] })).toEqual([]);
      expect(
        search(testDir, "d/.x/**/*.md", { ignore: ["**/node_modules/**"], type: "file" }),
      ).toEqual([]);
    });

    it("should refuse an unsupported pattern", () => {
      expect(() => search(testDir, "!a.md")).toThrow("Unsupported file search pattern");
      expect(() => search(testDir, "a?.md")).toThrow("Unsupported file search pattern");
      expect(() => search(testDir, "a/**")).toThrow("cannot end in `**`");
      expect(() => search(testDir, "*.md", { ignore: ["a?.md"] })).toThrow(
        "Unsupported file search pattern",
      );
      expect(() => search(testDir, "*.md", { ignore: ["{a,b}/**"] })).toThrow("cannot hold braces");
    });

    it("should refuse patterns that disagree about a link when links are not followed", () => {
      write("out/SECRET.md");
      write("in/sub/a.md");
      if (!isWindows) {
        symlinkSync("../out", join(testDir, "in", ".claude"));
      }
      const root = join(testDir, "in");
      const patterns = [".claude/**/*.md", "**/*.md"];
      expect(() => search(root, patterns, { followSymbolicLinks: false })).toThrow(
        "Unsupported file search: without following links",
      );
      expect(search(root, "**/*.md", { followSymbolicLinks: false })).toEqual(["sub/a.md"]);
      // The combinations `generate --delete` sweeps with.
      for (const swept of [
        ["*.md", "*/*.md"],
        ["*/profile.json", "*/prompt.md"],
        ["config.yaml", "checks/rulesync/*.yaml", "checks/rulesync-global/*.yaml"],
      ]) {
        expect(() => search(root, swept, { followSymbolicLinks: false })).not.toThrow();
      }
    });

    it("should find nothing in a missing directory and refuse a file as one", () => {
      write("file");
      expect(search(join(testDir, "missing"), ["*.md", "a.md"])).toEqual([]);
      expect(() => search(join(testDir, "file"), "*.md")).toThrow("must be a path to a directory");
    });

    it.skipIf(isWindows)("should search below a directory whose name holds a backslash", () => {
      // globby reads `b\\ack` as `b/ack` here, a directory somewhere else.
      write("b\\ack/a.md");
      write("b/ack/other.md");
      expect(search(join(testDir, "b\\ack"), "*.md")).toEqual(["a.md"]);
    });

    it.skipIf(isWindows)("should report a link that leads nowhere only among all entries", () => {
      symlinkSync("missing", join(testDir, "a.md"));
      expect(search(testDir, "*.md")).toEqual(["a.md"]);
      expect(search(testDir, "*.md", { type: "file" })).toEqual([]);
      expect(search(testDir, "a.md")).toEqual([]);
    });

    it.skipIf(!canLock)("should fail on an unreadable directory unless told otherwise", () => {
      write("a.md");
      write("locked/b.md");
      chmodSync(join(testDir, "locked"), 0);
      try {
        expect(() => search(testDir, "**/*.md")).toThrow("EACCES");
        expect(search(testDir, "**/*.md", { suppressErrors: true })).toEqual(["a.md"]);
      } finally {
        chmodSync(join(testDir, "locked"), 0o755);
      }
    });

    it.skipIf(isWindows)("should end on links that lead back up", () => {
      write("a/b/x.md");
      for (const name of ["l1", "l2", "l3"]) {
        symlinkSync(testDir, join(testDir, "a", "b", name));
        symlinkSync(".", join(testDir, "a", name));
      }
      expect(search(testDir, "**/*.md")).toEqual(["a/b/x.md"]);
    });

    it.skipIf(isWindows)("should fail when links multiply the entries to read", () => {
      write(`${"d/".repeat(8)}x.md`);
      for (let level = 0; level < 8; level++) {
        symlinkSync("d", join(testDir, "d/".repeat(level), "l"));
      }
      const { maxLinkedEntries } = LINKED_WALK_LIMITS;
      try {
        // 2 ** n - 1 routes of n names, `d` or `l` each, hold at least one `l`.
        // They lead to two entries each, and the 255 of eight names to one.
        LINKED_WALK_LIMITS.maxLinkedEntries = 2 * (2 ** 8 - 2 - 7) + 255;
        expect(search(testDir, "**/*.md")).toHaveLength(2 ** 8);
        LINKED_WALK_LIMITS.maxLinkedEntries--;
        expect(() => search(testDir, "**/*.md")).toThrow(
          "its symbolic links lead to more than 748 files and directories",
        );
        expect(search(testDir, "**/*.md", { followSymbolicLinks: false })).toHaveLength(1);
      } finally {
        LINKED_WALK_LIMITS.maxLinkedEntries = maxLinkedEntries;
      }
    });

    it.skipIf(isWindows)("should fail on a tree nested too deeply to follow links in", () => {
      write(`a/${"d/".repeat(LINKED_WALK_LIMITS.maxDepth)}x.md`);
      expect(search(join(testDir, "a"), "**/*.md")).toHaveLength(1);
      expect(() => search(testDir, "**/*.md")).toThrow("nested more than 200 directories deep");
      expect(search(testDir, "**/*.md", { followSymbolicLinks: false })).toHaveLength(1);
    });
  });

  describe("readGitignoreFiles", () => {
    const check = (options: { suppressErrors?: boolean } = {}) => {
      const isIgnored = readGitignoreFiles({
        rootDir: testDir,
        suppressErrors: options.suppressErrors ?? false,
      });
      return (path: string): boolean =>
        isIgnored(`${resolve(testDir, path).replaceAll("\\", "/")}/`);
    };

    it("should let the closest ignore file decide, but not below an ignored directory", () => {
      write(".gitignore", "build/\ngen/\n");
      write("a/.gitignore", "!build/\n/own/\n");
      write("gen/.gitignore", "!sub/\n");
      const isIgnored = check();
      expect(["build", "a/build", "a/own", "a/b/own", "gen/sub", "a"].filter(isIgnored)).toEqual([
        "build",
        "a/own",
        "gen/sub",
      ]);
    });

    it("should share rules between directories that differ in case, whichever is read first", () => {
      // A Git directory without a config: case is ignored.
      mkdirSync(join(testDir, ".git"));
      write("docs/.gitignore", "gen/\n");
      write("docs/out/file");
      write("Docs/gen/file");
      if (readdirSync(testDir).includes("Docs")) {
        write("Docs/.gitignore", "out/\n");
        const isIgnored = check();
        expect(["Docs/gen", "docs/out", "docs/gen", "Docs/out"].filter(isIgnored)).toHaveLength(4);
      }
    });

    it("should encode a path once per directory, however many ignore files apply", () => {
      const depth = 40;
      for (let level = 0; level <= depth; level += 1) {
        write([...Array.from({ length: level }, () => "a"), ".gitignore"].join("/"), "b\n/c\n");
      }
      const encode = vi.spyOn(Buffer, "from");
      try {
        expect(check()(Array.from({ length: depth }, () => "a").join("/"))).toBe(false);
        expect(encode.mock.calls.length).toBeLessThan(4 * depth);
      } finally {
        encode.mockRestore();
      }
    });

    it("should never ignore a path outside the root or the root itself", () => {
      write(".gitignore", "*\n");
      const isIgnored = check();
      expect(isIgnored("..")).toBe(false);
      expect(isIgnored(".")).toBe(false);
      expect(isIgnored("a")).toBe(true);
    });

    it("should not read an ignore file in .git, in node_modules or below an ignored directory", () => {
      write(".git/.gitignore", "a/\n");
      write("node_modules/p/.gitignore", "a/\n");
      write(".hidden/.gitignore", "a/\n");
      const isIgnored = check();
      expect([".git/a", "node_modules/p/a", ".hidden/a"].filter(isIgnored)).toEqual([".hidden/a"]);
    });

    it.skipIf(isWindows)("should not read an ignore file through a link", () => {
      write("rules", "a/\n");
      write("sub/real/.gitignore", "a/\n");
      symlinkSync("../rules", join(testDir, "sub", ".gitignore"));
      symlinkSync("real", join(testDir, "sub", "link"));
      const isIgnored = check();
      expect(["sub/a", "sub/link/a", "sub/real/a"].filter(isIgnored)).toEqual(["sub/real/a"]);
    });

    it.skipIf(!canLock)("should name an ignore file it cannot read, unless told otherwise", () => {
      write("a/.gitignore", "b/\n");
      write(".gitignore", "ignored*/\n");
      write("ignored-too/x");
      chmodSync(join(testDir, "a", ".gitignore"), 0);
      chmodSync(join(testDir, "ignored-too"), 0);
      try {
        expect(() => check()).toThrow(
          `Failed to read ignore file at ${join(testDir, "a", ".gitignore")}: EACCES`,
        );
        expect(check({ suppressErrors: true })("a/b")).toBe(false);
      } finally {
        chmodSync(join(testDir, "a", ".gitignore"), 0o644);
        chmodSync(join(testDir, "ignored-too"), 0o755);
      }
    });
  });

  // The search used to be globby's. These keep the results the same on random
  // trees, from a fixed seed so that a failure can be repeated.
  describe("compared with globby", () => {
    const DIRECTORY_NAMES = [
      "a",
      "b",
      "docs",
      "skills",
      "rules",
      "rules-x",
      ".agents",
      ".claude",
      ".git",
      ".hid",
      "node_modules",
      "vendor",
      "dist",
      "x.md",
      "AGENTS.md",
      "a b",
      "br[1]",
      "{a,b}",
      "(p)",
      "日本",
      "é",
      "!neg",
      "#h",
      "...",
      "constructor",
      "__proto__",
      "]",
      "a-b",
      "Build",
      ...(isWindows ? [] : ["A", "*.md", "b\\ack", "nl\nx", "trail ", "a|b"]),
      ...(isWindows ? [] : ["a\r", "a\f", "\va", "\u0001", "a\u007F", "\uFEFFa", "a\uFFFD", "\t"]),
    ];
    const FILE_NAMES = [
      "a.md",
      "b.mdc",
      "AGENTS.md",
      "SKILL.md",
      ".x.md",
      ".md",
      "x.yaml",
      "x.yml",
      "md",
      "config.json",
      "é.md",
      "br[1].md",
      "{a,b}.md",
      "a.b.md",
      ".rules",
      ...(isWindows ? [] : ["A.md", "agents.md", "*.md", "n\nl.md", "b\\s.md", "a.md "]),
      ...(isWindows ? [] : ["a\r.md", "\f.md", "a\u0001.md", "\uFEFF.md", "\u2028.md"]),
    ];
    const NAMES_IN_PATTERNS = [
      "a",
      "b",
      "docs",
      "skills",
      ".agents",
      ".claude",
      "AGENTS.md",
      "SKILL.md",
      "é",
      "x.md",
      "constructor",
      "日本",
      "#h",
      "...",
      "rules-*",
      "*",
      "**",
      "*.md",
      "*.{md,mdc}",
      "a*",
    ].filter((name) => name !== "constructor" && name !== "...");
    const PATTERNS = [
      "*.md",
      "**/*.md",
      "**/*.{md,mdc}",
      "*.{yaml,yml}",
      "{*,*/*,*/*/*,*/*/*/*}.md",
      "*/AGENTS.md",
      "**/AGENTS.md",
      "AGENTS.md",
      ".rules",
      ".claude/*.md",
      "**/*",
      "**/.agents/rules/*.md",
      "*/**/.claude/skills",
      ".agents/rules-*/**/*.md",
    ];
    const EXCLUSIONS = [
      "**/.*/**",
      "**/node_modules/**",
      "vendor/**",
      "dist/**",
      "AGENTS.md",
      "skills/**",
      "**/.*/**/.claude/skills",
      "**/a*",
      "*.md",
      "rules-*/**",
    ];

    function createRandom(seed: number) {
      let state = seed;
      const below = (limit: number): number => {
        // A multiplicative generator, exact within the safe integers.
        state = (state * 48_271) % 2_147_483_647;
        return state % limit;
      };
      const pick = <T>(items: readonly T[]): T => {
        const item = items[below(items.length)];
        if (item === undefined) {
          throw new Error("Nothing to pick from.");
        }
        return item;
      };
      return { below, pick, chance: (percent: number) => below(100) < percent };
    }

    function createTree(random: ReturnType<typeof createRandom>, root: string): string[] {
      const directories = [root];
      mkdirSync(root);
      const attempt = (create: () => void): void => {
        try {
          create();
        } catch {
          // The name is taken, by an entry of the other kind perhaps.
        }
      };
      for (let count = 12; count > 0; count -= 1) {
        const path = join(random.pick(directories), random.pick(DIRECTORY_NAMES));
        attempt(() => {
          mkdirSync(path);
          directories.push(path);
        });
      }
      for (let count = 16; count > 0; count -= 1) {
        const path = join(random.pick(directories), random.pick(FILE_NAMES));
        attempt(() => writeFileSync(path, "", { flag: "wx" }));
      }
      return directories;
    }

    function addLinks(random: ReturnType<typeof createRandom>, directories: string[]): void {
      // Only to files and to directories holding no link, so that no link leads
      // into a circle: that check is this module's own and not globby's.
      const leaves = directories.filter((directory) =>
        readdirSync(directory, { withFileTypes: true }).every((entry) => entry.isFile()),
      );
      const targets = [...leaves, ...leaves.flatMap((leaf) => join(leaf, "a.md")), "missing"];
      const holders = directories.filter((directory) => !leaves.includes(directory));
      for (let count = 3; count > 0 && holders.length > 0; count -= 1) {
        const names = random.chance(50) ? DIRECTORY_NAMES : FILE_NAMES;
        try {
          symlinkSync(random.pick(targets), join(random.pick(holders), random.pick(names)));
        } catch {
          // The name is taken.
        }
      }
    }

    it("should find the same entries", () => {
      const random = createRandom(20_261_222);
      let compared = 0;
      let nonEmpty = 0;
      for (let tree = 0; tree < 80; tree += 1) {
        const root = join(testDir, `tree-${tree}`);
        const directories = createTree(random, root);
        if (!isWindows) {
          addLinks(random, directories);
        }
        for (let query = 0; query < 12; query += 1) {
          const pattern = random.chance(60)
            ? random.pick(PATTERNS)
            : Array.from({ length: 1 + random.below(3) }, () =>
                random.pick(NAMES_IN_PATTERNS),
              ).join("/");
          if (pattern.includes("**/**") || pattern.endsWith("**")) {
            continue;
          }
          const type = random.pick(["file", "dir", "all"] as const);
          const followSymbolicLinks = random.chance(60);
          const dot = random.chance(15);
          const ignore = random.chance(50)
            ? [random.pick(EXCLUSIONS), random.pick(EXCLUSIONS)]
            : [];
          // globby cannot start in a directory whose name holds a backslash.
          const candidates = directories.filter((path) => isWindows || !path.includes("\\"));
          const cwd = random.chance(80) ? root : random.pick(candidates);
          const options = { cwd, followSymbolicLinks, dot, ignore, suppressErrors: true };
          const expected = globbySync(pattern, {
            ...options,
            absolute: true,
            onlyFiles: type === "file",
            onlyDirectories: type === "dir",
          });
          const actual = [
            ...searchFiles({ ...options, patterns: [pattern], type, skipDirectory: undefined }),
          ];
          expect({ tree, query, pattern, type, ...options, found: actual.toSorted() }).toEqual({
            tree,
            query,
            pattern,
            type,
            ...options,
            found: expected.toSorted(),
          });
          compared += 1;
          nonEmpty += expected.length > 0 ? 1 : 0;
        }
      }
      expect(compared).toBeGreaterThan(700);
      expect(nonEmpty).toBeGreaterThan(100);
    });

    it("should ignore the same directories", () => {
      const random = createRandom(4_397);
      const CLASSES = ["[a-c]", "[!a]", "[[:alpha:]]", "[]]", "[B-D]", "[ab", "[[:no:]]", "[\\]]"];
      const NAMES = DIRECTORY_NAMES.filter((name) => !name.includes("\\") && !name.includes("\n"));
      const createRule = (): string => {
        const segments = Array.from({ length: 1 + random.below(3) }, () => {
          const name = random.pick(NAMES);
          const at = random.below(name.length + 1);
          return random.pick([
            name,
            name,
            name,
            "*",
            "**",
            name.toUpperCase(),
            `${name.slice(0, at)}*`,
            `${name.slice(0, at)}?${name.slice(at + 1)}`,
            `${name.slice(0, at)}${random.pick(CLASSES)}${name.slice(at + 1)}`,
            `\\${name}`,
          ]);
        });
        return [
          random.chance(25) ? "!" : "",
          random.chance(30) ? "/" : "",
          segments.join(random.chance(15) ? "\\/" : "/"),
          random.chance(50) ? "/" : "",
          random.pick(["", "", "", "  ", "\\ ", "\t"]),
        ].join("");
      };
      // NUL, control characters, stray and cut-short UTF-8, byte order marks and
      // line separators, anywhere in the file. One character stands for one byte.
      const SPECIAL_BYTES = [
        "\0",
        "\0",
        "\0",
        "\r",
        "\r\r",
        "\f",
        "\v",
        "\u0001",
        "\u001B",
        "\u007F",
      ].concat([
        "\u00FF",
        "\u00C3",
        "\u00E2\u0080",
        "\u00EF\u00BB\u00BF",
        "\u00FF\u00FE",
        "\u00E2\u0080\u00A8",
      ]);
      const withSpecialBytes = (text: string): string => {
        let bytes = toByteString(text);
        for (let count = 1 + random.below(3); count > 0; count -= 1) {
          const lineEnd = bytes.indexOf("\n");
          const at = random.pick([0, Math.max(lineEnd, 0), lineEnd + 1, bytes.length]);
          const position = random.chance(50) ? at : random.below(bytes.length + 1);
          bytes = bytes.slice(0, position) + random.pick(SPECIAL_BYTES) + bytes.slice(position);
        }
        return bytes;
      };
      let compared = 0;
      let ignored = 0;
      for (let tree = 0; tree < 200; tree += 1) {
        const root = join(testDir, `tree-${tree}`);
        const directories = createTree(random, root);
        const config = random.pick(["none", "", "ignorecase = true", "ignorecase = false"]);
        mkdirSync(join(root, ".git"), { recursive: true });
        if (config !== "none" && statSync(join(root, ".git")).isDirectory()) {
          writeFileSync(join(root, ".git", "config"), `[core]\n\t${config}\n`);
        }
        const rules: Record<string, string> = {};
        for (const directory of [root, random.pick(directories), random.pick(directories)]) {
          const lineEnd = random.pick(["\n", "\n", "\r\n"]);
          const lines = Array.from({ length: 1 + random.below(4) }, createRule);
          const text = `${random.chance(10) ? "\uFEFF" : ""}${lines.join(lineEnd)}`;
          const content = random.chance(50) ? withSpecialBytes(text) : toByteString(text);
          rules[directory] = content;
          writeFileSync(join(directory, ".gitignore"), content, "latin1");
        }
        const paths = directories.map((path) => `${path.replaceAll("\\", "/")}/`);
        const expected = isIgnoredByIgnoreFilesSync("**/.gitignore", { cwd: root });
        const actual = readGitignoreFiles({ rootDir: root, suppressErrors: false });
        // A name holding a backslash is not one path to both.
        for (const path of isWindows
          ? paths
          : paths.filter((_, i) => !directories[i]?.includes("\\"))) {
          const expectedIgnored = expected(path);
          expect({ tree, path, config, rules, ignored: actual(path) }).toEqual({
            tree,
            path,
            config,
            rules,
            ignored: expectedIgnored,
          });
          compared += 1;
          ignored += expectedIgnored ? 1 : 0;
        }
      }
      expect(compared).toBeGreaterThan(1000);
      expect(ignored).toBeGreaterThan(100);
    });
  });
});
