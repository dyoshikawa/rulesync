// cspell:ignore uploadpack uploadpackfilter -- git config sections of upload-pack (uploadpack.allowFilter, uploadpackfilter.allow)
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mockExecFileAsync } = vi.hoisted(() => ({ mockExecFileAsync: vi.fn() }));

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("node:util", () => ({ promisify: () => mockExecFileAsync }));
// Keep the real helpers (ensureDir, removeDirectory, ...) available so the
// real-repository tests below can restore actual behavior per test.
vi.mock("../utils/file.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/file.js")>()),
  createTempDirectory: vi.fn(),
  removeTempDirectory: vi.fn(),
  directoryExists: vi.fn(),
  isSymlink: vi.fn(),
  listDirectoryEntryNames: vi.fn(),
  getFileSizeAndExecutableBit: vi.fn(),
  readFileBuffer: vi.fn(),
  resolvedRelativePath: vi.fn(),
}));
import { createMockLogger, getErrorChainText } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  createTempDirectory,
  directoryExists,
  getFileSizeAndExecutableBit,
  isSymlink,
  listDirectoryEntryNames,
  readFileBuffer,
  removeTempDirectory,
  resolvedRelativePath,
} from "../utils/file.js";
import {
  GitClientError,
  GitCommitNotInHistoryError,
  checkGitAvailable,
  fetchSkillFiles,
  resetGitCheck,
  resetGitHistoryDepths,
  resolveDefaultRef,
  resolveGitExcludePath,
  resolveRefTarget,
  resolveRefToSha,
  validateGitUrl,
  validateRef,
} from "./git-client.js";

const logger = createMockLogger();

const SHA = "a".repeat(40);

describe("git-client", () => {
  beforeEach(() => {
    vi.mocked(isSymlink).mockResolvedValue(false);
    vi.mocked(resolvedRelativePath).mockResolvedValue("skills");
  });

  afterEach(() => {
    vi.clearAllMocks();
    resetGitCheck();
    resetGitHistoryDepths();
  });

  describe("validateGitUrl", () => {
    it.each([
      ["https://github.com/owner/repo.git"],
      ["http://example.com/repo.git"],
      ["ssh://git@github.com/owner/repo.git"],
      ["git://example.com/repo.git"],
      ["file:///path/to/repo"],
      ["git@github.com:owner/repo.git"],
      ["user@host.example.com:path/to/repo.git"],
    ])("accepts valid URL: %s", (url) => {
      expect(() => validateGitUrl(url)).not.toThrow();
    });

    it.each([
      ["relative/path"],
      ["/absolute/path"],
      [""],
      ["javascript:alert(1)"],
      ["data:text/plain,hello"],
      ["@bare-at"],
    ])("rejects invalid URL: %s", (url) => {
      expect(() => validateGitUrl(url)).toThrow(GitClientError);
    });

    it("warns on insecure git:// protocol", () => {
      validateGitUrl("git://example.com/repo.git", { logger });
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining("unencrypted protocol"),
      );
    });

    it("warns on insecure http:// protocol", () => {
      validateGitUrl("http://example.com/repo.git", { logger });
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining("unencrypted protocol"),
      );
    });

    it("does not warn on https:// protocol", () => {
      validateGitUrl("https://example.com/repo.git", { logger });
      expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
    });

    it("rejects URLs with control characters", () => {
      expect(() => validateGitUrl("https://example.com/repo\x00.git")).toThrow(GitClientError);
      expect(() => validateGitUrl("https://example.com/repo\x00.git")).toThrow(
        "control character 0x00 at position 24",
      );
    });
  });

  describe("validateRef", () => {
    it("accepts valid refs", () => {
      expect(() => validateRef("main")).not.toThrow();
      expect(() => validateRef("v1.0.0")).not.toThrow();
      expect(() => validateRef("feature/branch")).not.toThrow();
    });

    it("rejects refs starting with dash", () => {
      expect(() => validateRef("-malicious")).toThrow(GitClientError);
    });

    it("rejects refs with control characters", () => {
      expect(() => validateRef("main\x00")).toThrow(GitClientError);
      expect(() => validateRef("main\n")).toThrow("control character 0x0a at position 4");
    });
  });

  describe("checkGitAvailable", () => {
    it("succeeds when git is available", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "git version 2.40.0" });
      await expect(checkGitAvailable()).resolves.toBeUndefined();
    });

    it("throws when git is not found", async () => {
      mockExecFileAsync.mockRejectedValue(new Error("ENOENT"));
      await expect(checkGitAvailable()).rejects.toThrow(GitClientError);
      await expect(checkGitAvailable()).rejects.toThrow("not installed");
    });

    it("caches the result after first success", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "git version 2.40.0" });
      await checkGitAvailable();
      await checkGitAvailable();
      // git --version should only be called once
      const versionCalls = mockExecFileAsync.mock.calls.filter(
        (c: any[]) => c[0] === "git" && c[1]?.[0] === "--version",
      );
      expect(versionCalls).toHaveLength(1);
    });
  });

  describe("resolveDefaultRef", () => {
    it("parses symref and SHA", async () => {
      mockExecFileAsync.mockResolvedValue({
        stdout: `ref: refs/heads/main\tHEAD\n${SHA}\tHEAD\n`,
      });
      expect(await resolveDefaultRef("https://example.com/repo.git")).toEqual({
        ref: "main",
        sha: SHA,
      });
    });

    it("wraps errors in GitClientError", async () => {
      mockExecFileAsync.mockRejectedValueOnce({ stdout: "git version 2.40.0" });
      mockExecFileAsync.mockRejectedValue(new Error("fail"));
      await expect(resolveDefaultRef("https://example.com/repo.git")).rejects.toThrow(
        GitClientError,
      );
    });
  });

  describe("resolveRefToSha", () => {
    it("returns SHA", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: `${SHA}\trefs/heads/main\n` });
      expect(await resolveRefToSha("https://example.com/repo.git", "main")).toBe(SHA);
    });

    it("throws when ref not found", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "" });
      await expect(resolveRefToSha("https://example.com/repo.git", "x")).rejects.toThrow(
        GitClientError,
      );
    });

    it("queries exact ref names instead of a suffix pattern", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: `${SHA}\trefs/heads/main\n` });
      await resolveRefToSha("https://example.com/repo.git", "main");
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        "git",
        [
          "ls-remote",
          "--",
          "https://example.com/repo.git",
          "refs/heads/main",
          "refs/tags/main",
          "refs/tags/main^{}",
        ],
        expect.anything(),
      );
    });

    it("ignores a same-suffix branch and returns the peeled commit of an annotated tag", async () => {
      const branchSha = "b".repeat(40);
      const tagObjectSha = "c".repeat(40);
      const tagCommitSha = "d".repeat(40);
      // A real `ls-remote` only prints the requested names; a stray suffix match
      // must still never win over the exact tag.
      mockExecFileAsync.mockResolvedValue({
        stdout: [
          `${branchSha}\trefs/heads/feature/v1`,
          `${tagObjectSha}\trefs/tags/v1`,
          `${tagCommitSha}\trefs/tags/v1^{}`,
          "",
        ].join("\n"),
      });
      expect(await resolveRefToSha("https://example.com/repo.git", "v1")).toBe(tagCommitSha);
    });

    it("does not resolve a ref that only matches by suffix", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: `${SHA}\trefs/heads/feature/v1\n` });
      await expect(resolveRefToSha("https://example.com/repo.git", "v1")).rejects.toThrow(
        /not found/,
      );
    });

    it("refuses a branch and a tag of the same name pointing at different commits", async () => {
      mockExecFileAsync.mockResolvedValue({
        stdout: `${"b".repeat(40)}\trefs/heads/v1\n${"c".repeat(40)}\trefs/tags/v1\n`,
      });
      await expect(resolveRefToSha("https://example.com/repo.git", "v1")).rejects.toThrow(
        /ambiguous/,
      );
    });

    it("accepts a branch and a tag of the same name pointing at the same commit", async () => {
      mockExecFileAsync.mockResolvedValue({
        stdout: `${SHA}\trefs/heads/v1\n${SHA}\trefs/tags/v1\n`,
      });
      expect(await resolveRefToSha("https://example.com/repo.git", "v1")).toBe(SHA);
    });
  });

  describe("resolveRefTarget", () => {
    it.each([
      { kind: "a branch", stdout: `${SHA}\trefs/heads/v1\n`, isTag: false },
      { kind: "a tag", stdout: `${SHA}\trefs/tags/v1\n`, isTag: true },
      {
        kind: "an annotated tag",
        stdout: `${"c".repeat(40)}\trefs/tags/v1\n${SHA}\trefs/tags/v1^{}\n`,
        isTag: true,
      },
      {
        kind: "a branch and a tag at the same commit",
        stdout: `${SHA}\trefs/heads/v1\n${SHA}\trefs/tags/v1\n`,
        isTag: true,
      },
    ])("tells whether the ref names a tag for $kind", async ({ stdout, isTag }) => {
      mockExecFileAsync.mockResolvedValue({ stdout });
      expect(await resolveRefTarget("https://example.com/repo.git", "v1")).toEqual({
        sha: SHA,
        isTag,
      });
    });
  });

  describe("resolveGitExcludePath", () => {
    it("resolves a relative --git-path against cwd", async () => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
        stdout: args[0] === "--version" ? "git version 2.40.0" : "\n.git/info/exclude\n",
      }));

      await expect(resolveGitExcludePath({ cwd: "/repo" })).resolves.toEqual({
        excludePath: join("/repo", ".git/info/exclude"),
        prefix: "",
      });
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        "git",
        ["rev-parse", "--show-prefix", "--git-path", "info/exclude"],
        expect.objectContaining({ cwd: "/repo" }),
      );
    });

    it("keeps an absolute path from a linked worktree and reports the prefix", async () => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
        stdout:
          args[0] === "--version"
            ? "git version 2.40.0"
            : "packages/app/\n/main/.git/info/exclude\n",
      }));

      await expect(resolveGitExcludePath({ cwd: "/wt/packages/app" })).resolves.toEqual({
        excludePath: "/main/.git/info/exclude",
        prefix: "packages/app/",
      });
    });

    it("throws a GitClientError outside a Git repository", async () => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
        if (args[0] === "--version") return { stdout: "git version 2.40.0" };
        throw new Error("fatal: not a git repository");
      });

      await expect(resolveGitExcludePath({ cwd: "/not-a-repo" })).rejects.toThrow(
        /Failed to resolve the Git exclude file/,
      );
    });

    it("throws when git returns no path", async () => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
        stdout: args[0] === "--version" ? "git version 2.40.0" : "\n",
      }));

      await expect(resolveGitExcludePath({ cwd: "/repo" })).rejects.toThrow(GitClientError);
    });
  });

  describe("fetchSkillFiles", () => {
    it("checks out a locked commit that is the ref's tip without fetching anything more", async () => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
        stdout: args.includes("rev-parse") ? `${SHA}\n` : "",
        stderr: "",
      }));
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockResolvedValue(false);

      await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        resolvedRef: SHA,
        skillsPath: "skills",
      });

      // The commit is never fetched by id: a remote serves commits no branch
      // or tag holds, such as those of pull-request refs.
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["fetch"]),
        expect.any(Object),
      );
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        "git",
        ["-C", "/tmp/test", "checkout", "--detach", SHA],
        expect.any(Object),
      );
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        "git",
        ["-C", "/tmp/test", "rev-parse", "HEAD"],
        expect.any(Object),
      );
    });

    /**
     * Answers the git commands of a clone whose ref's tip is `tip` and whose
     * history holds `SHA` once it was deepened `foundAfterFetches` times (never
     * when undefined). The history is complete after `--unshallow`. A fetch
     * asking for one of `refusedFilters` fails as a server that does not
     * support it would.
     */
    const mockHistory = (params: {
      tip: string;
      foundAfterFetches: number | undefined;
      refusedFilters?: string[];
    }) => {
      const { tip, foundAfterFetches, refusedFilters = [] } = params;
      let fetches = 0;
      let complete = false;
      let checkedOut = false;
      const found = () => foundAfterFetches !== undefined && fetches >= foundAfterFetches;
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
        if (args.includes("fetch")) {
          const filter = args.find((arg) => arg.startsWith("--filter="));
          if (filter !== undefined && refusedFilters.includes(filter)) {
            throw Object.assign(new Error("Command failed: git fetch"), {
              code: 128,
              stderr: `fatal: filter '${filter.slice("--filter=".length).split(":")[0]}' not supported\n`,
            });
          }
          fetches++;
          complete ||= args.includes("--unshallow");
        }
        if (args.includes("checkout")) {
          checkedOut = true;
        }
        if (args.includes("rev-list")) {
          return { stdout: `${tip}\n${found() ? `${SHA}\n` : ""}`, stderr: "" };
        }
        if (args.includes("merge-base")) {
          if (found()) {
            return { stdout: "", stderr: "" };
          }
          throw Object.assign(new Error("Command failed: git merge-base"), { code: 1 });
        }
        if (args.includes("--is-shallow-repository")) {
          return { stdout: complete ? "false\n" : "true\n", stderr: "" };
        }
        if (args.includes("rev-parse")) {
          return { stdout: `${checkedOut ? SHA : tip}\n`, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockResolvedValue(false);
    };

    const gitCommands = () =>
      mockExecFileAsync.mock.calls.map((call) => (call[1] as string[]).join(" "));

    const historyFetch = (depth: string) =>
      `-C /tmp/test fetch --no-tags --filter=tree:0 ${depth} origin`;

    it("deepens the clone step by step until the ref's history holds an older locked commit, then checks it out", async () => {
      mockHistory({ tip: "b".repeat(40), foundAfterFetches: 2 });

      await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        resolvedRef: SHA,
        skillsPath: "skills",
      });

      const commands = gitCommands();
      const listing = "-C /tmp/test rev-list HEAD";
      expect(commands.filter((command) => command.includes(" fetch "))).toEqual([
        historyFetch("--depth=64"),
        historyFetch("--depth=512"),
      ]);
      expect(commands.lastIndexOf(listing)).toBeGreaterThan(
        commands.indexOf(historyFetch("--depth=512")),
      );
      expect(commands.indexOf(`-C /tmp/test checkout --detach ${SHA}`)).toBeGreaterThan(
        commands.lastIndexOf(listing),
      );
      // The commit is never fetched by id, nor looked up while the history is
      // shallow, which git before 2.45 would turn into a fetch on demand.
      expect(commands.some((command) => command.includes(`origin ${SHA}`))).toBe(false);
      expect(commands.some((command) => command.includes("merge-base"))).toBe(false);
      for (const call of mockExecFileAsync.mock.calls) {
        if ((call[1] as string[]).includes("fetch")) {
          expect(call[2]).toMatchObject({ timeout: 300_000 });
        }
      }
    });

    it("tests ancestry with merge-base, never fetching on demand, once the whole history is fetched", async () => {
      mockHistory({ tip: "b".repeat(40), foundAfterFetches: 4 });

      await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        resolvedRef: SHA,
        skillsPath: "skills",
      });

      const commands = gitCommands();
      const ancestryCheck = `-C /tmp/test merge-base --is-ancestor ${SHA} HEAD`;
      expect(commands.indexOf(ancestryCheck)).toBeGreaterThan(
        commands.indexOf(historyFetch("--unshallow")),
      );
      expect(commands.indexOf(`-C /tmp/test checkout --detach ${SHA}`)).toBeGreaterThan(
        commands.indexOf(ancestryCheck),
      );
      const ancestryCall = mockExecFileAsync.mock.calls.find((call) =>
        (call[1] as string[]).includes("merge-base"),
      );
      expect(ancestryCall?.[2]).toMatchObject({ env: { GIT_NO_LAZY_FETCH: "1" } });
    });

    it("asks for commits and trees again when the server refuses the tree filter", async () => {
      mockHistory({
        tip: "b".repeat(40),
        foundAfterFetches: 1,
        refusedFilters: ["--filter=tree:0"],
      });

      await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        resolvedRef: SHA,
        skillsPath: "skills",
      });

      expect(gitCommands().filter((command) => command.includes(" fetch "))).toEqual([
        historyFetch("--depth=64"),
        "-C /tmp/test fetch --no-tags --filter=blob:none --depth=64 origin",
      ]);
      expect(gitCommands()).toContain(`-C /tmp/test checkout --detach ${SHA}`);
    });

    it("fails once the server refuses the clone's own filter too", async () => {
      mockHistory({
        tip: "b".repeat(40),
        foundAfterFetches: 1,
        refusedFilters: ["--filter=tree:0", "--filter=blob:none"],
      });

      await expect(
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          resolvedRef: SHA,
          skillsPath: "skills",
        }),
      ).rejects.toThrow(GitClientError);
      expect(gitCommands().filter((command) => command.includes(" fetch "))).toEqual([
        historyFetch("--depth=64"),
        "-C /tmp/test fetch --no-tags --filter=blob:none --depth=64 origin",
      ]);
    });

    // A server that ignores filters makes every filtered fetch print this warning.
    const IGNORED_FILTER_WARNING = "warning: filtering not recognized by server, ignoring\n";

    it.each([
      {
        name: "a dropped connection after the server ignored the filter",
        failure: { code: 128, stderr: `${IGNORED_FILTER_WARNING}fatal: early EOF\n` },
      },
      {
        name: "a timeout after the server ignored the filter",
        failure: { killed: true, signal: "SIGTERM", stderr: IGNORED_FILTER_WARNING },
      },
      {
        name: "a timeout, whatever was printed before it",
        failure: {
          killed: true,
          signal: "SIGTERM",
          stderr: "fatal: filter 'tree' not supported\n",
        },
      },
    ])(
      "does not retry a history fetch that failed for another reason: $name",
      async ({ failure }) => {
        mockHistory({ tip: "b".repeat(40), foundAfterFetches: 1 });
        const answer = mockExecFileAsync.getMockImplementation();
        mockExecFileAsync.mockImplementation(async (file: string, args: string[]) => {
          if (args.includes("fetch")) {
            throw Object.assign(new Error("Command failed: git fetch"), failure);
          }
          return answer?.(file, args);
        });

        await expect(
          fetchSkillFiles({
            url: "https://example.com/repo.git",
            ref: "main",
            resolvedRef: SHA,
            skillsPath: "skills",
          }),
        ).rejects.toThrow(GitClientError);
        expect(gitCommands().filter((command) => command.includes(" fetch "))).toEqual([
          historyFetch("--depth=64"),
        ]);
      },
    );

    it("goes straight to the depth that held the commit when the same commit is checked again", async () => {
      const fetch = () =>
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          resolvedRef: SHA,
          skillsPath: "skills",
        });
      mockHistory({ tip: "b".repeat(40), foundAfterFetches: 3 });
      await fetch();
      mockExecFileAsync.mockClear();
      mockHistory({ tip: "b".repeat(40), foundAfterFetches: 1 });

      await fetch();

      expect(gitCommands().filter((command) => command.includes(" fetch "))).toEqual([
        historyFetch("--depth=4096"),
      ]);
    });

    it("refuses a locked commit the ref's whole history does not hold, before checking it out", async () => {
      mockHistory({ tip: "b".repeat(40), foundAfterFetches: undefined });

      const fetching = fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        resolvedRef: SHA,
        skillsPath: "skills",
      });

      await expect(fetching).rejects.toThrow(GitCommitNotInHistoryError);
      await expect(fetching).rejects.toThrow(
        `Commit ${SHA} is not in the history of "main" in https://example.com/repo.git`,
      );
      expect(gitCommands().filter((command) => command.includes(" fetch "))).toEqual([
        historyFetch("--depth=64"),
        historyFetch("--depth=512"),
        historyFetch("--depth=4096"),
        historyFetch("--unshallow"),
      ]);
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["checkout"]),
        expect.any(Object),
      );
      expect(removeTempDirectory).toHaveBeenCalledWith("/tmp/test");
    });

    it("refuses a clone that does not start at the commit its ref was resolved to", async () => {
      mockHistory({ tip: "b".repeat(40), foundAfterFetches: 0 });

      await expect(
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "v1",
          resolvedRef: SHA,
          refTip: "c".repeat(40),
          skillsPath: "skills",
        }),
      ).rejects.toThrow(
        `Cloned "v1" of https://example.com/repo.git at ${"b".repeat(40)}, but it was resolved to ${"c".repeat(40)}`,
      );
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["checkout"]),
        expect.any(Object),
      );
    });

    it("checks out a locked commit from a clone that starts at the commit its ref was resolved to", async () => {
      mockHistory({ tip: "b".repeat(40), foundAfterFetches: 1 });

      await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "v1",
        resolvedRef: SHA,
        refTip: "b".repeat(40),
        skillsPath: "skills",
      });

      expect(gitCommands()).toContain(`-C /tmp/test checkout --detach ${SHA}`);
    });

    it("rejects a checkout that does not match the locked commit", async () => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
        stdout: args.includes("rev-parse") ? `${"b".repeat(40)}\n` : "",
        stderr: "",
      }));
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);

      await expect(
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          resolvedRef: SHA,
          skillsPath: "skills",
        }),
      ).rejects.toThrow("expected locked commit");
      expect(removeTempDirectory).toHaveBeenCalledWith("/tmp/test");
    });

    it("clones, walks, and returns files", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockImplementation(
        async (p: string) => p.endsWith("skills") || p.endsWith("skill-a"),
      );
      vi.mocked(listDirectoryEntryNames).mockImplementation(async (d: string) => {
        if (d.endsWith("skills")) return ["skill-a"];
        if (d.endsWith("skill-a")) return ["file.md"];
        return [];
      });
      vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 100, executable: false });
      vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("# Content"));

      const files = await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: "skills",
      });
      expect(files).toEqual([
        {
          relativePath: "skill-a/file.md",
          content: Buffer.from("# Content"),
          size: 100,
          executable: false,
        },
      ]);
      expect(removeTempDirectory).toHaveBeenCalledWith("/tmp/test");
    });

    it("reports the execute bit of each checked-out file", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockImplementation(
        async (p: string) => p.endsWith("skills") || p.endsWith("skill-a"),
      );
      vi.mocked(listDirectoryEntryNames).mockImplementation(async (d: string) => {
        if (d.endsWith("skills")) return ["skill-a"];
        if (d.endsWith("skill-a")) return ["SKILL.md", "run.sh"];
        return [];
      });
      vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });
      vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));
      vi.mocked(getFileSizeAndExecutableBit).mockImplementation(async (p: string) => ({
        size: 10,
        executable: p.endsWith("run.sh"),
      }));

      const files = await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: "skills",
      });

      expect(files.map(({ relativePath, executable }) => ({ relativePath, executable }))).toEqual([
        { relativePath: join("skill-a", "SKILL.md"), executable: false },
        { relativePath: join("skill-a", "run.sh"), executable: true },
      ]);
    });

    it("rejects skillsPath with path traversal", async () => {
      await expect(
        fetchSkillFiles({ url: "https://example.com/repo.git", ref: "main", skillsPath: "../etc" }),
      ).rejects.toThrow(GitClientError);
      await expect(
        fetchSkillFiles({ url: "https://example.com/repo.git", ref: "main", skillsPath: "../etc" }),
      ).rejects.toThrow("must be a relative path");
    });

    it("rejects absolute skillsPath", async () => {
      await expect(
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "/etc/passwd",
        }),
      ).rejects.toThrow(GitClientError);
    });

    it("rejects skillsPath with control characters", async () => {
      await expect(
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "skills\x00",
        }),
      ).rejects.toThrow("control character");
    });

    it("returns empty when skills dir missing", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockResolvedValue(false);

      expect(
        await fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "skills",
        }),
      ).toEqual([]);
    });

    it("passes -- separator before skillsPath in sparse-checkout", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockResolvedValue(false);

      await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: "skills",
      });

      const sparseCall = mockExecFileAsync.mock.calls.find((c: any[]) =>
        c[1]?.includes("sparse-checkout"),
      );
      expect(sparseCall?.[1]).toContain("--");
    });

    it("wraps non-GitClientError in GitClientError", async () => {
      mockExecFileAsync.mockResolvedValueOnce({ stdout: "git version 2.40.0" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      mockExecFileAsync.mockRejectedValue(new Error("clone failed"));

      await expect(
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "skills",
        }),
      ).rejects.toThrow(GitClientError);
      expect(removeTempDirectory).toHaveBeenCalledWith("/tmp/test");
    });

    it.each([".git", ".GIT", ".Git"])("skips %s directories", async (gitDirName) => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockImplementation(async (p: string) => p.endsWith("skills"));
      vi.mocked(listDirectoryEntryNames).mockResolvedValue([gitDirName, "file.md"]);
      vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });
      vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));

      const files = await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: "skills",
      });
      expect(files).toHaveLength(1);
      expect(files[0]?.relativePath).toBe("file.md");
    });

    it("skips symlinks and warns", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockImplementation(async (p: string) => p.endsWith("skills"));
      vi.mocked(listDirectoryEntryNames).mockResolvedValue(["link", "file.md"]);
      vi.mocked(isSymlink).mockImplementation(async (p: string) => p.endsWith("link"));
      vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });
      vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));

      const files = await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: "skills",
        logger,
      });
      expect(files).toHaveLength(1);
      expect(files[0]?.relativePath).toBe("file.md");
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.stringContaining("symlink"));
    });

    describe("control characters in the names of a fetched repository", () => {
      // ESC sequences that erase the line and recolor it, an OSC window title
      // ended by BEL, and the 8-bit CSI introducer U+009B.
      const NAME = "v3\u001b[2K\u001b]0;TITLE\u0007\u001b[32mFORGED\u009b0m";
      // oxlint-disable-next-line no-control-regex
      const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

      beforeEach(() => {
        mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
        vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
        vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
        vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));
      });

      const warnings = () => vi.mocked(logger.warn).mock.calls.map(([message]) => message);

      it("keeps them out of the warning for a skipped symlink", async () => {
        vi.mocked(directoryExists).mockImplementation(
          async (p: string) => p.endsWith("skills") || p.endsWith("alpha"),
        );
        vi.mocked(listDirectoryEntryNames).mockImplementation(async (d: string) =>
          d.endsWith("skills") ? ["alpha"] : [NAME, "SKILL.md"],
        );
        vi.mocked(isSymlink).mockImplementation(async (p: string) => p.endsWith(NAME));
        vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });

        await fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "skills",
          logger,
        });

        expect(warnings()).toEqual(['Skipping symlink "alpha/v3[2K]0;TITLE[32mFORGED0m".']);
      });

      it("keeps them out of the warning for a skipped oversized file", async () => {
        vi.mocked(directoryExists).mockImplementation(async (p: string) => p.endsWith("skills"));
        vi.mocked(listDirectoryEntryNames).mockResolvedValue([NAME, "SKILL.md"]);
        vi.mocked(getFileSizeAndExecutableBit).mockImplementation(async (p: string) => ({
          size: p.endsWith(NAME) ? 11 * 1024 * 1024 : 10,
          executable: false,
        }));

        const files = await fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "skills",
          logger,
        });

        expect(files.map((file) => file.relativePath)).toEqual(["SKILL.md"]);
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toMatch(/^Skipping file "v3\[2K\]0;TITLE\[32mFORGED0m" \(/);
        expect(warnings()[0]).not.toMatch(CONTROL_CHARACTER);
      });

      it("keeps the C1 controls of skillsPath out of the warning for an unsafe start directory", async () => {
        vi.mocked(directoryExists).mockResolvedValue(true);
        vi.mocked(resolvedRelativePath).mockResolvedValue("../outside");

        await fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "skills\u009b31m",
          logger,
        });

        expect(warnings()).toEqual([
          'Skipping "skills31m" from https://example.com/repo.git: it resolves outside the repository through a symlink.',
        ]);
      });
    });

    it("returns no files and warns when skillsPath resolves outside the clone through a symlink", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockImplementation(async (p: string) => p.endsWith("rules"));
      vi.mocked(resolvedRelativePath).mockResolvedValueOnce("../outside/rules");
      vi.mocked(listDirectoryEntryNames).mockResolvedValue(["secret.md"]);
      vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });
      vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));

      const files = await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: "rules",
        logger,
      });

      expect(files).toEqual([]);
      expect(vi.mocked(resolvedRelativePath)).toHaveBeenCalledWith({
        rootPath: "/tmp/test",
        targetPath: join("/tmp/test", "rules"),
      });
      expect(vi.mocked(listDirectoryEntryNames)).not.toHaveBeenCalled();
      expect(vi.mocked(readFileBuffer)).not.toHaveBeenCalled();
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining("resolves outside the repository"),
      );
      expect(vi.mocked(removeTempDirectory)).toHaveBeenCalledWith("/tmp/test");
    });

    it.each([".git", ".git/hooks", ".GIT"])(
      "returns no files and warns when skillsPath resolves into the clone's %s",
      async (resolved) => {
        mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
        vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
        vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
        vi.mocked(directoryExists).mockImplementation(async (p: string) => p.endsWith("rules"));
        vi.mocked(resolvedRelativePath).mockResolvedValueOnce(resolved);
        vi.mocked(listDirectoryEntryNames).mockResolvedValue(["config"]);
        vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });
        vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));

        const files = await fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "rules",
          logger,
        });

        expect(files).toEqual([]);
        expect(vi.mocked(listDirectoryEntryNames)).not.toHaveBeenCalled();
        expect(vi.mocked(readFileBuffer)).not.toHaveBeenCalled();
        expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
          expect.stringContaining('resolves into the ".git" directory'),
        );
        expect(vi.mocked(removeTempDirectory)).toHaveBeenCalledWith("/tmp/test");
      },
    );

    it("walks skillsPath whose name merely starts with .git", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockImplementation(async (p: string) => p.endsWith(".github"));
      vi.mocked(resolvedRelativePath).mockResolvedValueOnce(".github");
      vi.mocked(listDirectoryEntryNames).mockResolvedValue(["a.md"]);
      vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });
      vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));

      const files = await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: ".github",
      });

      expect(files.map((f) => f.relativePath)).toEqual(["a.md"]);
    });

    it("walks skillsPath when it resolves inside the clone", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockImplementation(async (p: string) => p.endsWith("rules"));
      vi.mocked(listDirectoryEntryNames).mockResolvedValue(["a.md"]);
      vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });
      vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));

      const files = await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: "rules",
      });

      expect(vi.mocked(resolvedRelativePath)).toHaveBeenCalledWith({
        rootPath: "/tmp/test",
        targetPath: join("/tmp/test", "rules"),
      });
      expect(files).toEqual([
        { relativePath: "a.md", content: Buffer.from("content"), size: 10, executable: false },
      ]);
    });

    it.each(["", ".", "./", "./.", ".//", ".\\"])(
      "disables sparse-checkout when skillsPath is %j (repo root)",
      async (skillsPath) => {
        mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
        vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
        vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
        vi.mocked(directoryExists).mockResolvedValue(true);
        vi.mocked(listDirectoryEntryNames).mockResolvedValue([]);

        await fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath,
        });

        // Must call `sparse-checkout disable`, not `sparse-checkout set ...`.
        const calls = mockExecFileAsync.mock.calls.map((c: any[]) => c[1] as string[]);
        const disableCall = calls.find(
          (args) => args?.includes("sparse-checkout") && args.includes("disable"),
        );
        const setCall = calls.find(
          (args) => args?.includes("sparse-checkout") && args.includes("set"),
        );
        expect(disableCall).toBeDefined();
        expect(setCall).toBeUndefined();
      },
    );

    it("uses the clone directory itself as the skills root when skillsPath is the repo root", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      const seenDirs: string[] = [];
      vi.mocked(directoryExists).mockImplementation(async (p: string) => {
        seenDirs.push(p);
        // Only treat the clone root as a directory; descended children are
        // files so the walk terminates quickly.
        return p === "/tmp/test";
      });
      vi.mocked(listDirectoryEntryNames).mockResolvedValue(["root-file.md"]);
      vi.mocked(getFileSizeAndExecutableBit).mockResolvedValue({ size: 10, executable: false });
      vi.mocked(readFileBuffer).mockResolvedValue(Buffer.from("content"));

      const files = await fetchSkillFiles({
        url: "https://example.com/repo.git",
        ref: "main",
        skillsPath: ".",
      });

      expect(files).toHaveLength(1);
      // The clone root must be walked directly: a relative path computed against
      // `<tmpDir>/.` would yield "./root-file.md" instead of "root-file.md".
      expect(files[0]?.relativePath).toBe("root-file.md");
      expect(seenDirs).toContain("/tmp/test");
      // The skills root must be `tmpDir` itself, never a naive `<tmpDir>/.`
      // (which a string-concatenated `join(tmpDir, ".")` would produce).
      expect(seenDirs).not.toContain("/tmp/test/.");
    });

    it("throws GitClientError at max directory depth", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      // Every entry is a directory, creating infinite depth
      vi.mocked(directoryExists).mockResolvedValue(true);
      vi.mocked(listDirectoryEntryNames).mockResolvedValue(["nested"]);

      await expect(
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "skills",
        }),
      ).rejects.toThrow(GitClientError);
      await expect(
        fetchSkillFiles({
          url: "https://example.com/repo.git",
          ref: "main",
          skillsPath: "skills",
        }),
      ).rejects.toThrow("max depth");
    });
  });
  describe.skipIf(process.platform === "win32")("fetchSkillFiles against a real repository", () => {
    let testDir: string;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      const actualFile =
        await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
      const { execFile: realExecFile } =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const { promisify: realPromisify } =
        await vi.importActual<typeof import("node:util")>("node:util");
      mockExecFileAsync.mockImplementation(realPromisify(realExecFile));
      vi.mocked(createTempDirectory).mockImplementation(actualFile.createTempDirectory);
      vi.mocked(removeTempDirectory).mockImplementation(actualFile.removeTempDirectory);
      vi.mocked(directoryExists).mockImplementation(actualFile.directoryExists);
      vi.mocked(isSymlink).mockImplementation(actualFile.isSymlink);
      vi.mocked(listDirectoryEntryNames).mockImplementation(actualFile.listDirectoryEntryNames);
      vi.mocked(getFileSizeAndExecutableBit).mockImplementation(
        actualFile.getFileSizeAndExecutableBit,
      );
      vi.mocked(readFileBuffer).mockImplementation(actualFile.readFileBuffer);
      vi.mocked(resolvedRelativePath).mockImplementation(actualFile.resolvedRelativePath);
      ({ testDir, cleanup } = await setupTestDirectory());
    });

    afterEach(async () => {
      await cleanup();
    });

    const git = (cwd: string, args: string[]) =>
      mockExecFileAsync("git", [
        "-C",
        cwd,
        "-c",
        "user.name=test",
        "-c",
        "user.email=t@example.com",
        // Commit unsigned even on a machine whose global git config signs commits.
        "-c",
        // cspell:disable-next-line
        "commit.gpgsign=false",
        ...args,
      ]);

    /** Creates a repository at `<testDir>/src` with `setup` applied, committed on `main`. */
    const createRepo = async (setup: (repoDir: string) => Promise<void>): Promise<string> => {
      const repoDir = join(testDir, "src");
      await mkdir(repoDir, { recursive: true });
      await git(repoDir, ["init", "-q", "-b", "main"]);
      await setup(repoDir);
      await git(repoDir, ["add", "-A"]);
      await git(repoDir, ["commit", "-q", "-m", "init"]);
      return `file://${repoDir}`;
    };

    const writeOutsideRule = async (dir: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "secret.md"), "outside content\n");
    };

    it("returns no files when the fetched directory is a symlink pointing outside the clone", async () => {
      const outsideDir = join(testDir, "outside-rules");
      await writeOutsideRule(outsideDir);
      const url = await createRepo(async (repoDir) => {
        await symlink(outsideDir, join(repoDir, "rules"));
        await mkdir(join(repoDir, "skills", "my-skill"), { recursive: true });
        await writeFile(join(repoDir, "skills", "my-skill", "SKILL.md"), "skill\n");
      });

      const rules = await fetchSkillFiles({ url, ref: "main", skillsPath: "rules", logger });
      expect(rules).toEqual([]);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining("resolves outside the repository"),
      );

      const skills = await fetchSkillFiles({ url, ref: "main", skillsPath: "skills", logger });
      expect(skills.map((f) => f.relativePath)).toEqual([join("my-skill", "SKILL.md")]);
    });

    it("returns no files when the fetched directory is a symlink to the clone's own .git", async () => {
      const url = await createRepo(async (repoDir) => {
        await symlink(".git", join(repoDir, "rules"));
      });

      const files = await fetchSkillFiles({ url, ref: "main", skillsPath: "rules", logger });
      expect(files).toEqual([]);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('resolves into the ".git" directory'),
      );
    });

    it("returns no files when a parent of the fetched path is a symlink pointing outside the clone", async () => {
      const outsideParent = join(testDir, "outside-parent");
      await writeOutsideRule(join(outsideParent, "rules"));
      const url = await createRepo(async (repoDir) => {
        await symlink(outsideParent, join(repoDir, "a"));
      });

      const files = await fetchSkillFiles({ url, ref: "main", skillsPath: "a/rules", logger });
      expect(files).toEqual([]);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining("resolves outside the repository"),
      );
    });

    it("reads binary skill assets without decoding them as UTF-8", async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
      const url = await createRepo(async (repoDir) => {
        await mkdir(join(repoDir, "skills", "demo"), { recursive: true });
        await writeFile(join(repoDir, "skills", "demo", "logo.png"), bytes);
      });

      const files = await fetchSkillFiles({ url, ref: "main", skillsPath: "skills", logger });
      expect(files).toMatchObject([{ relativePath: join("demo", "logo.png"), content: bytes }]);
    });

    describe("a locked commit", () => {
      /** Commits `content` as skills/demo/SKILL.md on the checked-out branch and returns the commit. */
      const commitSkill = async (repoDir: string, content: string): Promise<string> => {
        await mkdir(join(repoDir, "skills", "demo"), { recursive: true });
        await writeFile(join(repoDir, "skills", "demo", "SKILL.md"), content);
        await git(repoDir, ["add", "-A"]);
        await git(repoDir, ["commit", "-q", "-m", content.trim()]);
        const { stdout } = await git(repoDir, ["rev-parse", "HEAD"]);
        return stdout.trim();
      };

      /** Adds `count` commits that change nothing on top of `main`, in one `git fast-import`. */
      const appendEmptyCommits = async (repoDir: string, count: number): Promise<void> => {
        const { stdout: head } = await git(repoDir, ["rev-parse", "HEAD"]);
        const stream = Array.from({ length: count }, (_, index) =>
          [
            "commit refs/heads/main",
            "committer test <t@example.com> 1700000000 +0000",
            "data 4",
            "pad",
            ...(index === 0 ? [`from ${head.trim()}`] : []),
            "",
          ].join("\n"),
        ).join("\n");
        const { execFileSync } =
          await vi.importActual<typeof import("node:child_process")>("node:child_process");
        execFileSync("git", ["-C", repoDir, "fast-import", "--quiet"], { input: `${stream}\n` });
      };

      /**
       * A repository whose `main` holds `trusted v1` and then `trusted v2`
       * (tagged `v2`) and `trusted v3`, followed by `laterCommits` commits that
       * change nothing, plus a commit `untrusted` branched off v1 that only
       * `refs/pull/7/head` holds, or no ref at all. With `allowFilter`, it
       * serves partial clones, which leave out what is not asked for; with
       * `"blob:none"`, only those that leave out file contents.
       */
      const createRepoWithSideCommit = async (params: {
        pullRef: boolean;
        allowFilter?: boolean | "blob:none";
        laterCommits?: number;
      }) => {
        const { pullRef, allowFilter = false, laterCommits = 0 } = params;
        const repoDir = join(testDir, "src");
        await mkdir(repoDir, { recursive: true });
        await git(repoDir, ["init", "-q", "-b", "main"]);
        if (allowFilter) {
          await git(repoDir, ["config", "uploadpack.allowFilter", "true"]);
        }
        if (allowFilter === "blob:none") {
          await git(repoDir, ["config", "uploadpackfilter.allow", "false"]);
          await git(repoDir, ["config", "uploadpackfilter.blob:none.allow", "true"]);
        }
        const v1 = await commitSkill(repoDir, "trusted v1\n");
        await git(repoDir, ["checkout", "-q", "-b", "side"]);
        const untrusted = await commitSkill(repoDir, "untrusted\n");
        if (pullRef) {
          await git(repoDir, ["update-ref", "refs/pull/7/head", untrusted]);
        }
        await git(repoDir, ["checkout", "-q", "main"]);
        await git(repoDir, ["branch", "-q", "-D", "side"]);
        const v2 = await commitSkill(repoDir, "trusted v2\n");
        await git(repoDir, ["tag", "v2"]);
        const v3 = await commitSkill(repoDir, "trusted v3\n");
        if (laterCommits > 0) {
          await appendEmptyCommits(repoDir, laterCommits);
        }
        return { repoDir, url: `file://${repoDir}`, v1, v2, v3, untrusted };
      };

      it("checks out an older commit from the history of the ref", async () => {
        const { url, v1 } = await createRepoWithSideCommit({ pullRef: false });

        const files = await fetchSkillFiles({
          url,
          ref: "main",
          resolvedRef: v1,
          skillsPath: "skills",
        });

        expect(files.map(({ relativePath, content }) => ({ relativePath, content }))).toEqual([
          { relativePath: join("demo", "SKILL.md"), content: Buffer.from("trusted v1\n") },
        ]);
      });

      it("checks the history of a tag", async () => {
        const { url, v1, v3 } = await createRepoWithSideCommit({ pullRef: false });

        const files = await fetchSkillFiles({
          url,
          ref: "v2",
          resolvedRef: v1,
          skillsPath: "skills",
        });
        expect(files.map(({ content }) => content)).toEqual([Buffer.from("trusted v1\n")]);

        await expect(
          fetchSkillFiles({ url, ref: "v2", resolvedRef: v3, skillsPath: "skills" }),
        ).rejects.toThrow(GitCommitNotInHistoryError);
      });

      it.each([
        { holder: "only a pull-request ref", pullRef: true, allowFilter: false },
        { holder: "no ref", pullRef: false, allowFilter: false },
        { holder: "only a pull-request ref", pullRef: true, allowFilter: true },
        { holder: "no ref", pullRef: false, allowFilter: true },
      ])(
        "refuses a commit that $holder holds (partial clone: $allowFilter)",
        async ({ pullRef, allowFilter }) => {
          const { url, untrusted } = await createRepoWithSideCommit({ pullRef, allowFilter });

          await expect(
            fetchSkillFiles({ url, ref: "main", resolvedRef: untrusted, skillsPath: "skills" }),
          ).rejects.toThrow(`Commit ${untrusted} is not in the history of "main"`);
        },
      );

      it.each([false, true, "blob:none"] as const)(
        "deepens the clone past its first step to find an older commit (partial clone: %s)",
        async (allowFilter) => {
          const { url, v1 } = await createRepoWithSideCommit({
            pullRef: true,
            allowFilter,
            laterCommits: 70,
          });

          const files = await fetchSkillFiles({
            url,
            ref: "main",
            resolvedRef: v1,
            skillsPath: "skills",
          });

          expect(files.map(({ content }) => content)).toEqual([Buffer.from("trusted v1\n")]);
        },
      );

      it("refuses a branch standing in for the tag of the same name", async () => {
        const { repoDir, url, v2, untrusted } = await createRepoWithSideCommit({ pullRef: true });
        // `git clone --branch v2` takes this branch over the tag `v2`.
        await git(repoDir, ["branch", "v2", untrusted]);

        await expect(resolveRefTarget(url, "v2")).rejects.toThrow(/ambiguous/);
        await expect(
          fetchSkillFiles({
            url,
            ref: "v2",
            resolvedRef: untrusted,
            refTip: v2,
            skillsPath: "skills",
          }),
        ).rejects.toThrow(`Cloned "v2" of ${url} at ${untrusted}, but it was resolved to ${v2}`);
      });
    });
  });

  describe("credentials in the URL", () => {
    const SECRET = "s3cr3t-t0ken";
    const URL_WITH_SECRET = `https://ci-user:${SECRET}@example.com/team/repo.git`;
    const REDACTED_URL = "https://***@example.com/team/repo.git";

    /** The error `execFile` rejects with: its message lists the whole command line. */
    function gitFailure(args: string[]): Error {
      return Object.assign(
        new Error(
          `Command failed: git ${args.join(" ")}\nfatal: unable to access '${URL_WITH_SECRET}/'`,
        ),
        { stderr: `fatal: unable to access '${URL_WITH_SECRET}/'` },
      );
    }

    /** `git --version` succeeds and every other git command fails. */
    function failEveryGitCommand(): void {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
        if (args.includes("--version")) {
          return { stdout: "git version 2.40.0", stderr: "" };
        }
        throw gitFailure(args);
      });
    }

    /** The message of the rejection, after checking its whole cause chain for the secret. */
    async function messageOf(promise: Promise<unknown>): Promise<string> {
      const error = await promise.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(GitClientError);
      expect(getErrorChainText(error)).not.toContain(SECRET);
      return error instanceof Error ? error.message : "";
    }

    it.each([
      [` https://ci-user:${SECRET}@fake.invalid/o/r.git`],
      [`\thttps://ci-user:${SECRET}@fake.invalid/o/r.git`],
      [`https:/ci-user:${SECRET}@fake.invalid/o/r.git`],
      [`//ci-user:${SECRET}@fake.invalid/o/r.git`],
      [`${SECRET}@fake.invalid/o/r.git`],
      [`ci-user:${SECRET}@fake.invalid/o/r.git`],
      [`git+https://${SECRET}@fake.invalid/o/r.git`],
      [`"https://ci-user:${SECRET}@fake.invalid/o/r.git"`],
    ])("keeps them out of the error that refuses the malformed URL %j", (url) => {
      let message = "";
      try {
        validateGitUrl(url, { logger });
      } catch (error) {
        expect(error).toBeInstanceOf(GitClientError);
        message = getErrorChainText(error);
      }

      expect(message).toMatch(/Unsupported or unsafe git URL|contains control character/);
      expect(message).not.toContain(SECRET);
    });

    it.each([
      // An unencoded "/", "?" or "#" in the password ends the authority early.
      [`https://ci-user:${SECRET}/x@fake.invalid/o/r.git`],
      [`https://ci-user:${SECRET}?x@fake.invalid/o/r.git`],
      [`https://ci-user:${SECRET}#x@fake.invalid/o/r.git`],
      // A fullwidth "@" is not a separator, so the host would hold the credentials.
      [`https://ci-user:${SECRET}＠fake.invalid/o/r.git`],
    ])("refuses %s, whose authority is not a host, before running git", async (url) => {
      const message = await messageOf(resolveDefaultRef(url));

      expect(message).toContain("has no valid host or port");
      expect(mockExecFileAsync).not.toHaveBeenCalled();
    });

    it.each([
      ["https://example.com:8443/team/repo.git"],
      ["https://[::1]:8443/team/repo.git"],
      ["ssh://git@example.com:2222/team/repo.git"],
      ["https://example.com/team/repo@v1.git"],
      ["file:///srv/git/repo.git"],
    ])("still accepts %s", (url) => {
      expect(() => validateGitUrl(url)).not.toThrow();
    });

    it("advises the scp form for an SSH URL with a path where the port belongs", () => {
      expect(() => validateGitUrl("ssh://github.com:o/r.git")).toThrow(
        'Git URL "ssh://github.com:o/r.git" has no valid host or port. What follows the ":" after the host must be a port number; for a path, use the scp form (git@host:owner/repo.git) or put a "/" after the host.',
      );
    });

    it.each([
      [`https://nohost.invalid/${SECRET}@fake.invalid/o/r.git`],
      [`https://first.last:12345/${SECRET}@127.0.0.1:9/o/r.git`],
      [`https://to.ken/${SECRET}@fake.invalid/o/r.git`],
      // Nothing follows the real host.
      [`https://to.invalid/${SECRET}@fake.invalid`],
      [`https://to.invalid/${SECRET}@fake.invalid:8443`],
      [`https://to.invalid/${SECRET}@fake.invalid?ref=/a`],
      // The token ends with the unencoded "/".
      [`https://${SECRET}.invalid/@fake.invalid/o/r.git`],
    ])("keeps a dotted token with an unencoded slash out of the errors for %s", async (url) => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
        if (args.includes("--version")) {
          return { stdout: "git version 2.40.0", stderr: "" };
        }
        throw new Error(`Command failed: git ${args.join(" ")}`);
      });

      const message = await messageOf(resolveDefaultRef(url));

      expect(message).toContain("Failed to resolve default ref for https://***@");
    });

    it.each([
      ["ssh://git@host/o/r", "ssh://git@host/o/r"],
      ["ssh://git@host:2222/o/r.git", "ssh://git@host:2222/o/r.git"],
      ["ssh://git@intranet/o/r", "ssh://git@intranet/o/r"],
    ])("names the SSH remote %s on a host without a dot as written", async (url, shown) => {
      failEveryGitCommand();

      await expect(resolveDefaultRef(url)).rejects.toThrow(
        `Failed to resolve default ref for ${shown}`,
      );
    });

    it("hides the user name of a git:// URL, which has no use for one", () => {
      validateGitUrl(`git://${SECRET}@fake.invalid/o/r.git`, { logger });

      expect(logger.warn).toHaveBeenCalledWith(
        'URL "git://***@fake.invalid/o/r.git" uses an unencrypted protocol. Consider using https:// or ssh:// instead.',
      );
    });

    it("keeps them out of the unsupported-URL error", () => {
      const url = `ftp://ci-user:${SECRET}@example.com/team/repo.git`;

      expect(() => validateGitUrl(url)).toThrow(
        'Unsupported or unsafe git URL: "ftp://***@example.com/team/repo.git"',
      );
      expect(() => validateGitUrl(url)).not.toThrow(SECRET);
    });

    it("keeps them out of the unencrypted-protocol warning", () => {
      validateGitUrl(`http://ci-user:${SECRET}@example.com/team/repo.git`, { logger });

      expect(logger.warn).toHaveBeenCalledWith(
        'URL "http://***@example.com/team/repo.git" uses an unencrypted protocol. Consider using https:// or ssh:// instead.',
      );
    });

    it("keeps them out of the errors of resolveDefaultRef", async () => {
      failEveryGitCommand();
      const failed = await messageOf(resolveDefaultRef(URL_WITH_SECRET));
      expect(failed).toBe(`Failed to resolve default ref for ${REDACTED_URL}`);

      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      const unparsed = await messageOf(resolveDefaultRef(URL_WITH_SECRET));
      expect(unparsed).toBe(`Could not parse default branch from: ${REDACTED_URL}`);
    });

    it("keeps them out of the errors of resolveRefToSha", async () => {
      failEveryGitCommand();
      const failed = await messageOf(resolveRefToSha(URL_WITH_SECRET, "main"));
      expect(failed).toBe(`Failed to resolve ref "main" for ${REDACTED_URL}`);

      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      const missing = await messageOf(resolveRefToSha(URL_WITH_SECRET, "main"));
      expect(missing).toBe(`Ref "main" not found in ${REDACTED_URL}`);

      mockExecFileAsync.mockResolvedValue({
        stdout: `${"b".repeat(40)}\trefs/heads/v1\n${"c".repeat(40)}\trefs/tags/v1\n`,
        stderr: "",
      });
      const ambiguous = await messageOf(resolveRefToSha(URL_WITH_SECRET, "v1"));
      expect(ambiguous).toContain(`is ambiguous in ${REDACTED_URL}:`);
      expect(ambiguous).not.toContain(SECRET);
    });

    it("keeps them out of the error of a failed clone", async () => {
      failEveryGitCommand();
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);

      const message = await messageOf(
        fetchSkillFiles({ url: URL_WITH_SECRET, ref: "main", skillsPath: "skills", logger }),
      );

      expect(message).toBe(`Failed to fetch skill files from ${REDACTED_URL}`);
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["clone", URL_WITH_SECRET]),
        expect.any(Object),
      );
    });

    it("keeps them out of the warning for an unsafe start directory", async () => {
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
      vi.mocked(createTempDirectory).mockResolvedValue("/tmp/test");
      vi.mocked(removeTempDirectory).mockResolvedValue(undefined);
      vi.mocked(directoryExists).mockResolvedValue(true);
      vi.mocked(resolvedRelativePath).mockResolvedValue("../outside");

      await fetchSkillFiles({ url: URL_WITH_SECRET, ref: "main", skillsPath: "skills", logger });

      expect(logger.warn).toHaveBeenCalledWith(
        `Skipping "skills" from ${REDACTED_URL}: it resolves outside the repository through a symlink.`,
      );
    });
  });
});
