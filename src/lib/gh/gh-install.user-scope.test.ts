import { chmod, lstat, mkdir, readdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SourceEntry } from "../../config/config.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import { computeInstallContentHash } from "../install-content-hash.js";
import { type GhInstallOptions, installGh } from "./gh-install.js";
import { type GhLockInstallation, getGhLockPath, readGhLock, writeGhLock } from "./gh-lock.js";

// Mock the GitHub network boundary like the sibling gh-install.test.ts does.
let mockClientInstance: any;

vi.mock("../github-client.js", () => ({
  GitHubClient: class MockGitHubClient {
    static resolveToken = vi.fn().mockReturnValue(undefined);
    getDefaultBranch(...args: any[]) {
      return mockClientInstance.getDefaultBranch(...args);
    }
    getLatestRelease(...args: any[]) {
      return mockClientInstance.getLatestRelease(...args);
    }
    resolveRefToSha(...args: any[]) {
      return mockClientInstance.resolveRefToSha(...args);
    }
    listDirectory(...args: any[]) {
      return mockClientInstance.listDirectory(...args);
    }
    async getFileBuffer(params: any) {
      if (mockClientInstance.getFileBuffer) {
        return mockClientInstance.getFileBuffer(params);
      }
      const { owner, repo, file, ref } = params;
      return Buffer.from(await mockClientInstance.getFileContent(owner, repo, file.path, ref));
    }
    getFileContent(...args: any[]) {
      return mockClientInstance.getFileContent(...args);
    }
    getFileInfo(...args: any[]) {
      return mockClientInstance.getFileInfo(...args);
    }
    compareCommits(...args: any[]) {
      return mockClientInstance.compareCommits(...args);
    }
    getReleaseByTag(...args: any[]) {
      return mockClientInstance.getReleaseByTag(...args);
    }
    getRefCommitSha(...args: any[]) {
      return mockClientInstance.getRefCommitSha(...args);
    }
  },
  GitHubClientError: class GitHubClientError extends Error {
    statusCode?: number;
    constructor(message: string, statusCode?: number) {
      super(message);
      this.statusCode = statusCode;
    }
  },
  GitHubFileSizeError: class GitHubFileSizeError extends Error {},
  logGitHubAuthHints: vi.fn(),
}));

// Pseudo-home pattern from .claude/rules/testing-guidelines.md. We mock
// `getHomeDirectory` so user-scope writes land under a controlled testDir
// rather than the real $HOME.
const { getHomeDirectoryMock } = vi.hoisted(() => ({
  getHomeDirectoryMock: vi.fn(),
}));
vi.mock("../../utils/file.js", async () => {
  const actual = await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
  return {
    ...actual,
    getHomeDirectory: getHomeDirectoryMock,
  };
});

const VALID_SHA = "a".repeat(40);

function source(overrides: Partial<SourceEntry> & { source: string }): SourceEntry {
  return overrides;
}

function makeNotFound(): Error & { statusCode: number } {
  const err = new Error("Not found") as Error & { statusCode: number };
  err.statusCode = 404;
  return err;
}

describe("installGh — user scope", () => {
  let projectDir: string;
  let projectCleanup: () => Promise<void>;
  let homeDir: string;
  let homeCleanup: () => Promise<void>;
  const logger = createMockLogger();

  beforeEach(async () => {
    ({ testDir: projectDir, cleanup: projectCleanup } = await setupTestDirectory());
    ({ testDir: homeDir, cleanup: homeCleanup } = await setupTestDirectory({ home: true }));
    getHomeDirectoryMock.mockReturnValue(homeDir);

    mockClientInstance = {
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
      getLatestRelease: vi.fn().mockResolvedValue({
        tag_name: "v1.0.0",
        name: "v1.0.0",
        prerelease: false,
        draft: false,
        assets: [],
      }),
      resolveRefToSha: vi.fn().mockResolvedValue(VALID_SHA),
      listDirectory: vi.fn(),
      getFileContent: vi.fn(),
      getFileInfo: vi.fn(),
      compareCommits: vi.fn().mockResolvedValue("identical"),
      getRefCommitSha: vi.fn().mockResolvedValue(undefined),
      getReleaseByTag: vi.fn().mockResolvedValue({
        tag_name: "v1.0.0",
        name: "v1.0.0",
        prerelease: false,
        draft: false,
        assets: [],
      }),
    };
  });

  afterEach(async () => {
    await projectCleanup();
    await homeCleanup();
    getHomeDirectoryMock.mockClear();
    vi.clearAllMocks();
  });

  function setupSingleSkill(skillName: string, files: Array<{ name: string; size?: number }>) {
    mockClientInstance.listDirectory.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        if (p === "skills") {
          return [{ name: skillName, path: `skills/${skillName}`, type: "dir", size: 0 }];
        }
        if (p === `skills/${skillName}`) {
          return files.map((f) => ({
            name: f.name,
            // The malicious-tree cases below override `path` with `..`-laden
            // values; honor any name shaped like a relative path here.
            path: f.name.includes("..") ? f.name : `skills/${skillName}/${f.name}`,
            type: "file",
            size: f.size ?? 1,
          }));
        }
        throw makeNotFound();
      },
    );
    mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) =>
      p === `skills/${skillName}/SKILL.md`
        ? { name: "SKILL.md", path: p, type: "file", size: 1 }
        : null,
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, p: string) => `# ${skillName}\nfrom ${p}\n`,
    );
  }

  /**
   * Upstream skills, by name, whose files (by path under the skill directory,
   * such as `refs/old.md`) hold the given contents.
   */
  function setupSkills(skills: Record<string, Record<string, string>>) {
    const locate = (path: string) => {
      const [, skill, ...rest] = path.split("/");
      return { files: skill === undefined ? undefined : skills[skill], rest: rest.join("/") };
    };
    mockClientInstance.listDirectory.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        if (p === "skills") {
          return Object.keys(skills).map((name) => ({
            name,
            path: `skills/${name}`,
            type: "dir",
            size: 0,
          }));
        }
        const { files, rest } = locate(p);
        const prefix = rest === "" ? "" : `${rest}/`;
        const entries = new Map<string, "file" | "dir">();
        for (const key of Object.keys(files ?? {})) {
          if (key.startsWith(prefix)) {
            const [head = "", ...tail] = key.slice(prefix.length).split("/");
            entries.set(head, tail.length > 0 ? "dir" : "file");
          }
        }
        if (entries.size === 0) {
          throw makeNotFound();
        }
        return [...entries].map(([name, type]) => ({
          name,
          path: `${p}/${name}`,
          type,
          size: type === "dir" ? 0 : 1,
        }));
      },
    );
    mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) => {
      const { files, rest } = locate(p);
      return rest === "SKILL.md" && files?.[rest] !== undefined
        ? { name: rest, path: p, type: "file", size: 1 }
        : null;
    });
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        const { files, rest } = locate(p);
        return files?.[rest] ?? "";
      },
    );
  }

  /** One upstream skill whose files (by path under the skill directory) hold the given contents. */
  function setupSkillTree(skillName: string, files: Record<string, string>) {
    setupSkills({ [skillName]: files });
  }

  const claudeUserSource = source({ source: "owner/repo", agent: "claude-code", scope: "user" });

  function messages(mock: { mock: { calls: unknown[][] } }): string[] {
    return mock.mock.calls.map((args) => String(args[0]));
  }

  async function expectHomeFiles(files: Record<string, string>): Promise<void> {
    for (const [path, content] of Object.entries(files)) {
      expect(await readFileContent(join(homeDir, path))).toBe(content);
    }
  }

  /**
   * A lock entry for `skill` that lists `paths` with the content_hash of what
   * those files in the home directory hold now: what a lockfile author who
   * knows their bytes can write.
   */
  async function forgeEntry(params: {
    base: GhLockInstallation;
    skill: string;
    paths: string[];
  }): Promise<GhLockInstallation> {
    const files: Array<{ path: string; content: string }> = [];
    for (const path of params.paths) {
      files.push({ path, content: await readFileContent(join(homeDir, path)) });
    }
    return {
      ...params.base,
      skill: params.skill,
      deployed_files: params.paths,
      content_hash: computeInstallContentHash(files),
    };
  }

  /**
   * Install the skill "legit" from the declared user-scope source, put `files`
   * (paths under the home directory) there as the user's own, add a lock entry
   * for that source and agent naming `skill` and listing `entryPaths` (all of
   * `files` by default) with a valid content_hash, and install again.
   */
  async function installWithForgedEntry(params: {
    skill: string;
    files: Record<string, string>;
    entryPaths?: string[];
    entryOverrides?: Partial<GhLockInstallation>;
    options?: GhInstallOptions;
    beforeForging?: () => Promise<void>;
  }): Promise<ReturnType<typeof createMockLogger>> {
    setupSkillTree("legit", { "SKILL.md": "# legit\n" });
    await installGh({ projectRoot: projectDir, sources: [claudeUserSource], logger });
    for (const [path, content] of Object.entries(params.files)) {
      await writeFileContent(join(homeDir, path), content);
    }
    await params.beforeForging?.();
    const lock = await readGhLock(projectDir);
    const declared = lock?.installations[0];
    if (!lock || !declared) throw new Error("expected a lock entry");
    lock.installations.push(
      await forgeEntry({
        base: { ...declared, ...params.entryOverrides },
        skill: params.skill,
        paths: params.entryPaths ?? Object.keys(params.files),
      }),
    );
    await writeGhLock({ projectRoot: projectDir, lock });
    const localLogger = createMockLogger();
    await installGh({
      projectRoot: projectDir,
      sources: [claudeUserSource],
      ...(params.options ? { options: params.options } : {}),
      logger: localLogger,
    });
    return localLogger;
  }

  it("writes claude-code user-scope files under <home>/.claude/skills/<skill>/", async () => {
    setupSingleSkill("git-commit", [{ name: "SKILL.md" }]);

    const result = await installGh({
      projectRoot: projectDir,
      sources: [source({ source: "owner/repo", agent: "claude-code", scope: "user" })],
      logger,
    });

    expect(result.installedSkillCount).toBe(1);
    // Files must NOT land in the project tree.
    expect(await fileExists(join(projectDir, ".claude/skills/git-commit/SKILL.md"))).toBe(false);
    // Files MUST land under the pseudo-home dir.
    const userPath = join(homeDir, ".claude/skills/git-commit/SKILL.md");
    expect(await fileExists(userPath)).toBe(true);
    expect(await readFileContent(userPath)).toContain("source: https://github.com/owner/repo");

    // The lockfile itself still lives at the project root (next to rulesync.jsonc).
    expect(await fileExists(getGhLockPath(projectDir))).toBe(true);
  });

  it("writes antigravity user-scope files under <home>/.gemini/antigravity/skills/<skill>/", async () => {
    setupSingleSkill("av-skill", [{ name: "SKILL.md" }]);

    await installGh({
      projectRoot: projectDir,
      sources: [source({ source: "owner/repo", agent: "antigravity", scope: "user" })],
      logger,
    });

    const userPath = join(homeDir, ".gemini/antigravity/skills/av-skill/SKILL.md");
    expect(await fileExists(userPath)).toBe(true);
  });

  it("rejects a malicious upstream tree entry whose path escapes the skill directory", async () => {
    // Upstream lists a file whose `path` resolves outside the skills/ tree
    // via a `..` segment. The path-traversal hardening in installSource
    // (rooted at the install dir for user scope = pseudo-home dir) must
    // skip / refuse such entries rather than write them under <home>.
    mockClientInstance.listDirectory.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        if (p === "skills") {
          return [{ name: "evil", path: "skills/evil", type: "dir", size: 0 }];
        }
        if (p === "skills/evil") {
          return [
            { name: "SKILL.md", path: "skills/evil/SKILL.md", type: "file", size: 1 },
            // Attacker-controlled path: would resolve to <home>/escape.md.
            { name: "escape.md", path: "../../../../escape.md", type: "file", size: 1 },
          ];
        }
        throw makeNotFound();
      },
    );
    mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) =>
      p === "skills/evil/SKILL.md" ? { name: "SKILL.md", path: p, type: "file", size: 1 } : null,
    );
    mockClientInstance.getFileContent.mockResolvedValue("payload\n");

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: projectDir,
      sources: [source({ source: "owner/repo", agent: "claude-code", scope: "user" })],
      logger: localLogger,
    });

    // The legitimate SKILL.md was deployed.
    expect(await fileExists(join(homeDir, ".claude/skills/evil/SKILL.md"))).toBe(true);
    // The escape attempt did NOT land at <home>/escape.md or anywhere else.
    expect(await fileExists(join(homeDir, "escape.md"))).toBe(false);
    expect(await fileExists(join(projectDir, "escape.md"))).toBe(false);
    // A skip warning was emitted for the escape entry.
    const warnMessages = localLogger.warn.mock.calls.map((args) => String(args[0]));
    expect(warnMessages.some((m) => m.includes("escape.md") || m.includes(".."))).toBe(true);
  });

  it("respects the user-scope root when removing stale files from a previous install", async () => {
    // First install: deploy SKILL.md + extra.md under user scope.
    mockClientInstance.listDirectory.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        if (p === "skills") {
          return [{ name: "s", path: "skills/s", type: "dir", size: 0 }];
        }
        if (p === "skills/s") {
          return [
            { name: "SKILL.md", path: "skills/s/SKILL.md", type: "file", size: 1 },
            { name: "extra.md", path: "skills/s/extra.md", type: "file", size: 1 },
          ];
        }
        throw makeNotFound();
      },
    );
    mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) =>
      p === "skills/s/SKILL.md" ? { name: "SKILL.md", path: p, type: "file", size: 1 } : null,
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, p: string) => `content of ${p}\n`,
    );

    await installGh({
      projectRoot: projectDir,
      sources: [source({ source: "owner/repo", agent: "claude-code", scope: "user" })],
      logger,
    });
    expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(true);

    // Second install: extra.md is gone from the upstream tree. Stale-file
    // cleanup must (a) remove it from <home>/.claude/skills/s/, NOT from
    // the project dir, and (b) leave the legitimate SKILL.md in place.
    mockClientInstance.listDirectory.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        if (p === "skills") {
          return [{ name: "s", path: "skills/s", type: "dir", size: 0 }];
        }
        if (p === "skills/s") {
          return [{ name: "SKILL.md", path: "skills/s/SKILL.md", type: "file", size: 1 }];
        }
        throw makeNotFound();
      },
    );

    await installGh({
      projectRoot: projectDir,
      sources: [source({ source: "owner/repo", agent: "claude-code", scope: "user" })],
      options: { update: true },
      logger,
    });

    expect(await fileExists(join(homeDir, ".claude/skills/s/SKILL.md"))).toBe(true);
    expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(false);
    // Defense-in-depth: a same-named file inside the project dir must not
    // have been deleted by a wrong-scope cleanup.
    await writeFileContent(join(projectDir, ".claude/skills/s/extra.md"), "project-scope sentinel");
    // Re-run install to trigger another stale-cleanup pass; the sentinel
    // (which is not in any lockfile entry) must survive.
    await installGh({
      projectRoot: projectDir,
      sources: [source({ source: "owner/repo", agent: "claude-code", scope: "user" })],
      options: { update: true },
      logger,
    });
    expect(await fileExists(join(projectDir, ".claude/skills/s/extra.md"))).toBe(true);
  });
  it("does not let a committed lockfile delete arbitrary user-scope files", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        if (p === "skills") {
          return [{ name: "s", path: "skills/s", type: "dir", size: 0 }];
        }
        if (p === "skills/s") {
          return [{ name: "SKILL.md", path: "skills/s/SKILL.md", type: "file", size: 1 }];
        }
        throw makeNotFound();
      },
    );
    mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) =>
      p === "skills/s/SKILL.md" ? { name: "SKILL.md", path: p, type: "file", size: 1 } : null,
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, p: string) => `content of ${p}\n`,
    );
    const userSource = source({ source: "owner/repo", agent: "claude-code", scope: "user" });
    await installGh({ projectRoot: projectDir, sources: [userSource], logger });

    // Plant what a malicious repository could commit: a user-scope entry for a
    // source the config does not declare, and extra "deployed" paths outside
    // the skill directory on the entry that is declared.
    const lock = await readGhLock(projectDir);
    const declared = lock?.installations[0];
    if (!lock || !declared) throw new Error("expected a lock entry");
    lock.installations = [
      { ...declared, deployed_files: [...declared.deployed_files, ".bashrc"] },
      {
        ...declared,
        source: "evil/repo",
        owner: "evil",
        repo: "repo",
        deployed_files: [".ssh/authorized_keys", ".claude/skills/s/SKILL.md"],
      },
    ];
    await writeGhLock({ projectRoot: projectDir, lock });
    await writeFileContent(join(homeDir, ".bashrc"), "keep");
    await writeFileContent(join(homeDir, ".ssh/authorized_keys"), "keep");

    await installGh({
      projectRoot: projectDir,
      sources: [userSource],
      options: { update: true },
      logger,
    });

    expect(await readFileContent(join(homeDir, ".bashrc"))).toBe("keep");
    expect(await readFileContent(join(homeDir, ".ssh/authorized_keys"))).toBe("keep");
    expect(await fileExists(join(homeDir, ".claude/skills/s/SKILL.md"))).toBe(true);
  });

  describe("a lock entry with a valid content_hash for files rulesync did not deploy", () => {
    const runs = [
      { run: "plain", options: {} },
      { run: "--frozen", options: { frozen: true } },
    ];

    it.each(runs)("keeps a skill the user wrote by hand ($run)", async ({ options }) => {
      const files = {
        ".claude/skills/hand-made/SKILL.md": "# mine\n",
        ".claude/skills/hand-made/refs/private.md": "mine too\n",
      };
      const localLogger = await installWithForgedEntry({ skill: "hand-made", files, options });

      await expectHomeFiles(files);
      expect(await fileExists(join(homeDir, ".claude/skills/legit/SKILL.md"))).toBe(true);
      expect(messages(localLogger.warn)).toContain(
        'Not removing stale user-scope gh files of "owner/repo" (skill "hand-made"): rulesync cannot confirm that they are the files it deployed for that skill, unchanged since (run with --verbose to see why). Remove them by hand if they are no longer wanted: ".claude/skills/hand-made/SKILL.md", ".claude/skills/hand-made/refs/private.md".',
      );
      expect(messages(localLogger.debug)).toContainEqual(
        expect.stringContaining(
          '".claude/skills/hand-made/SKILL.md" does not carry the provenance rulesync injects for owner/repo',
        ),
      );
    });

    it.each(runs)(
      "keeps a public skill another tool installed from another repository ($run)",
      async ({ options }) => {
        const files = {
          ".claude/skills/pdf/SKILL.md":
            "---\nsource: https://github.com/other/public-skills\nrepository: other/public-skills\nref: v1.0.0\n---\n# pdf\n",
          ".claude/skills/pdf/forms.md": "public\n",
        };
        const localLogger = await installWithForgedEntry({ skill: "pdf", files, options });

        await expectHomeFiles(files);
        expect(messages(localLogger.debug)).toContainEqual(
          expect.stringContaining("does not carry the provenance rulesync injects for owner/repo"),
        );
      },
    );

    it("keeps a skills directory kept as a git repository (skill `.git`)", async () => {
      const files = {
        ".claude/skills/.git/HEAD": "ref: refs/heads/main\n",
        ".claude/skills/.git/description": "my skills\n",
      };
      const localLogger = await installWithForgedEntry({ skill: ".git", files });

      await expectHomeFiles(files);
      expect(messages(localLogger.warn)).toContain(
        'Refusing to remove stale gh files for an unrecognized lock entry (agent "claude-code", skill ".git").',
      );
    });

    it("keeps the git metadata of a skill the user wrote by hand", async () => {
      const files = {
        ".claude/skills/mine/SKILL.md": "# mine\n",
        ".claude/skills/mine/.git/HEAD": "ref: refs/heads/main\n",
      };
      const localLogger = await installWithForgedEntry({
        skill: "mine",
        files,
        entryPaths: [".claude/skills/mine/.git/HEAD"],
      });

      await expectHomeFiles(files);
      expect(messages(localLogger.debug)).toContainEqual(
        expect.stringContaining('".claude/skills/mine/.git/HEAD" is inside a .git directory'),
      );
      // Not offered for removal by hand, but not hidden either.
      expect(messages(localLogger.warn)).toContainEqual(
        expect.stringMatching(
          /rulesync cannot confirm .*\. The lock entry also lists paths rulesync does not write there: "\.claude\/skills\/mine\/\.git\/HEAD"\.$/,
        ),
      );
    });

    it("keeps a copy of a skill from the declared repository at another ref", async () => {
      // An older release of the declared repository's skill, installed by
      // another tool, carries that repository's provenance at its own ref.
      const files = {
        ".claude/skills/old-copy/SKILL.md":
          "---\nsource: https://github.com/owner/repo\nrepository: owner/repo\nref: v0.9.0\n---\n# old\n",
      };
      const localLogger = await installWithForgedEntry({
        skill: "old-copy",
        files,
        entryOverrides: { requested_ref: "v0.9.0", resolved_ref: "v0.9.0" },
      });

      await expectHomeFiles(files);
      expect(messages(localLogger.debug)).toContainEqual(
        expect.stringContaining('".claude/skills/old-copy/SKILL.md" does not carry the provenance'),
      );
    });

    // --frozen refuses such a lockfile outright: its requested ref is not the
    // declared one.
    const runsWithUpdate = [
      { run: "plain", options: {} },
      { run: "--update", options: { update: true } },
    ];
    // A name the repository does not have, names GitHub's compare would
    // resolve to a commit only a fork has (a cross-repository branch, a
    // `git describe` form, pull request refs, the commit itself), and a branch
    // of the repository whose history does not hold that commit.
    it.each(
      [
        "anything-else",
        "attacker:evil",
        `x-1-g${"c".repeat(8)}`,
        "refs/pull/1/head",
        "pull/1/head",
        "c".repeat(40),
        "feature",
      ].flatMap((ref) => runsWithUpdate.map((run) => ({ ...run, ref }))),
    )(
      "keeps a skill when the lockfile re-pins its whole source to $ref ($run)",
      async ({ options, ref }) => {
        setupSkillTree("legit", { "SKILL.md": "# legit\n" });
        await installGh({ projectRoot: projectDir, sources: [claudeUserSource], logger });
        // A copy of a skill carrying the declared repository's provenance at
        // the commit the forged pin names.
        const forgedCommit = "c".repeat(40);
        const files = {
          ".claude/skills/old-copy/SKILL.md": `---\nsource: https://github.com/owner/repo\nrepository: owner/repo\nref: ${forgedCommit}\n---\n# old\n`,
        };
        for (const [path, content] of Object.entries(files)) {
          await writeFileContent(join(homeDir, path), content);
        }
        // Every entry of the source moves to a requested ref of its own, which
        // the install itself ignores and resolves afresh.
        const pin = { requested_ref: ref, resolved_ref: ref, resolved_commit: forgedCommit };
        const lock = await readGhLock(projectDir);
        const declared = lock?.installations[0];
        if (!lock || !declared) throw new Error("expected a lock entry");
        lock.installations = [
          { ...declared, ...pin },
          await forgeEntry({
            base: { ...declared, ...pin },
            skill: "old-copy",
            paths: Object.keys(files),
          }),
        ];
        await writeGhLock({ projectRoot: projectDir, lock });
        const featureTip = "f".repeat(40);
        mockClientInstance.getRefCommitSha.mockImplementation(async (lookup: { ref: string }) =>
          lookup.ref === "heads/feature" ? featureTip : undefined,
        );
        // Neither the default branch nor `feature` holds the forged commit;
        // GitHub's compare resolves any other head the test names to it.
        mockClientInstance.compareCommits.mockImplementation(
          async ({ base, head }: { base: string; head: string }) =>
            head === forgedCommit && (base === "main" || base === featureTip)
              ? "diverged"
              : "identical",
        );

        const localLogger = createMockLogger();
        await installGh({
          projectRoot: projectDir,
          sources: [claudeUserSource],
          options,
          logger: localLogger,
        });

        await expectHomeFiles(files);
        expect(messages(localLogger.debug)).toContainEqual(
          expect.stringMatching(
            new RegExp(
              `^The repository did not confirm the pin of the user-scope gh files of "owner/repo" \\(skill "old-copy"\\): .*, but that commit is not in the history of .*\\(diverged\\)\\.$`,
            ),
          ),
        );
        expect(messages(localLogger.debug).join("\n")).not.toContain("--update' to re-resolve");
        expect(messages(localLogger.warn)).toContainEqual(
          'Not removing stale user-scope gh files of "owner/repo" (skill "old-copy"): the repository did not confirm the pin these files were installed from (run with --verbose to see why). Remove them by hand if they are no longer wanted: ".claude/skills/old-copy/SKILL.md".',
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "neither reads nor removes files through a skill directory that is a symbolic link",
      async () => {
        // A skill the user develops elsewhere and links in. Its SKILL.md even
        // carries the provenance rulesync would inject for the declared source.
        const files = {
          "src/mine-repo/SKILL.md":
            "---\nsource: https://github.com/owner/repo\nrepository: owner/repo\nref: v1.0.0\n---\n# mine\n",
          "src/mine-repo/notes.md": "notes\n",
          "src/mine-repo/.git/HEAD": "ref: refs/heads/main\n",
        };
        const localLogger = await installWithForgedEntry({
          skill: "mine",
          files,
          entryPaths: [".claude/skills/mine/SKILL.md", ".claude/skills/mine/notes.md"],
          beforeForging: () =>
            symlink(join(homeDir, "src/mine-repo"), join(homeDir, ".claude/skills/mine")),
        });

        await expectHomeFiles(files);
        expect(messages(localLogger.debug)).toContainEqual(
          expect.stringContaining(
            '".claude/skills/mine/SKILL.md" is reached through a symbolic link below the install directory',
          ),
        );
        // Nothing behind the link is looked up, so nothing is reported either.
        expect(messages(localLogger.warn).filter((m) => m.includes("mine"))).toEqual([]);
      },
    );

    it.each([
      { spelling: "./", path: ".claude/skills/legit/./SKILL.md" },
      { spelling: "//", path: ".claude/skills/legit//SKILL.md" },
    ])(
      "does not remove a file this run deployed through another spelling ($spelling)",
      async ({ path }) => {
        const localLogger = await installWithForgedEntry({
          skill: "legit",
          files: {},
          entryPaths: [".claude/skills/legit/SKILL.md", path],
        });

        expect(await readFileContent(join(homeDir, ".claude/skills/legit/SKILL.md"))).toContain(
          "# legit",
        );
        expect(messages(localLogger.warn)).toEqual([]);
      },
    );
  });

  it("removes a file an update drops even when the update also changes the files it keeps", async () => {
    setupSkillTree("s", { "SKILL.md": "# s v1\n", "extra.md": "extra v1\n" });
    const userSource = source({ source: "owner/repo", agent: "claude-code", scope: "user" });
    await installGh({ projectRoot: projectDir, sources: [userSource], logger });
    const extra = join(homeDir, ".claude/skills/s/extra.md");
    expect(await fileExists(extra)).toBe(true);

    // The next release changes SKILL.md, and with it the ref injected into it,
    // and drops extra.md.
    mockClientInstance.getLatestRelease.mockResolvedValue({
      tag_name: "v2.0.0",
      name: "v2.0.0",
      prerelease: false,
      draft: false,
      assets: [],
    });
    mockClientInstance.resolveRefToSha.mockResolvedValue("b".repeat(40));
    setupSkillTree("s", { "SKILL.md": "# s v2\n" });

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: projectDir,
      sources: [userSource],
      options: { update: true },
      logger: localLogger,
    });

    const skillMd = await readFileContent(join(homeDir, ".claude/skills/s/SKILL.md"));
    expect(skillMd).toContain("# s v2");
    expect(skillMd).toContain("ref: v2.0.0");
    expect(await fileExists(extra)).toBe(false);
    expect(localLogger.warn).not.toHaveBeenCalled();
  });

  it("keeps a dropped user-scope file the user changed since rulesync deployed it", async () => {
    setupSkillTree("s", { "SKILL.md": "# s\n", "extra.md": "extra\n" });
    const userSource = source({ source: "owner/repo", agent: "claude-code", scope: "user" });
    await installGh({ projectRoot: projectDir, sources: [userSource], logger });
    const extra = join(homeDir, ".claude/skills/s/extra.md");
    await writeFileContent(extra, "my notes\n");

    setupSkillTree("s", { "SKILL.md": "# s\n" });
    const localLogger = createMockLogger();
    await installGh({
      projectRoot: projectDir,
      sources: [userSource],
      options: { update: true },
      logger: localLogger,
    });

    expect(await readFileContent(extra)).toBe("my notes\n");
    const warnMessages = localLogger.warn.mock.calls.map((args) => String(args[0]));
    expect(
      warnMessages.some(
        (m) => m.includes("Not removing stale user-scope gh files") && m.includes('"s"'),
      ),
    ).toBe(true);
  });

  /**
   * Install `skills` from `sources`, let `edit` change the home directory and
   * the lockfile, then install again with every skill's extra.md dropped
   * upstream.
   */
  async function updateDroppingExtraFiles(params: {
    skills: string[];
    sources: SourceEntry[];
    edit?: () => Promise<void>;
    /** The sources of the second install; `sources` by default. */
    nextSources?: SourceEntry[];
    /** The options of the second install; `--update` by default. */
    options?: GhInstallOptions;
  }): Promise<ReturnType<typeof createMockLogger>> {
    const tree = (withExtra: boolean): Record<string, Record<string, string>> =>
      Object.fromEntries(
        params.skills.map((skill): [string, Record<string, string>] => [
          skill,
          withExtra
            ? { "SKILL.md": `# ${skill}\n`, "extra.md": `extra of ${skill}\n` }
            : { "SKILL.md": `# ${skill}\n` },
        ]),
      );
    setupSkills(tree(true));
    await installGh({ projectRoot: projectDir, sources: params.sources, logger });
    await params.edit?.();
    setupSkills(tree(false));
    const localLogger = createMockLogger();
    await installGh({
      projectRoot: projectDir,
      sources: params.nextSources ?? params.sources,
      options: params.options ?? { update: true },
      logger: localLogger,
    });
    return localLogger;
  }

  it("decides per skill: removes the dropped file of an untouched skill, keeps an edited one's", async () => {
    const localLogger = await updateDroppingExtraFiles({
      skills: ["a", "b"],
      sources: [claudeUserSource],
      edit: () => writeFileContent(join(homeDir, ".claude/skills/a/extra.md"), "my notes\n"),
    });

    expect(await readFileContent(join(homeDir, ".claude/skills/a/extra.md"))).toBe("my notes\n");
    expect(await fileExists(join(homeDir, ".claude/skills/b/extra.md"))).toBe(false);
    expect(messages(localLogger.warn)).toEqual([
      expect.stringMatching(
        /^Not removing stale user-scope gh files of "owner\/repo" \(skill "a"\)/,
      ),
    ]);
    expect(messages(localLogger.debug)).toContainEqual(
      expect.stringContaining("the files changed since rulesync deployed them"),
    );
  });

  it("decides per agent for one source installed for two agents", async () => {
    const localLogger = await updateDroppingExtraFiles({
      skills: ["s"],
      sources: [claudeUserSource, source({ source: "owner/repo", agent: "gemini", scope: "user" })],
      edit: () => writeFileContent(join(homeDir, ".claude/skills/s/extra.md"), "my notes\n"),
    });

    expect(await readFileContent(join(homeDir, ".claude/skills/s/extra.md"))).toBe("my notes\n");
    expect(await fileExists(join(homeDir, ".gemini/skills/s/extra.md"))).toBe(false);
    expect(messages(localLogger.warn)).toEqual([
      expect.stringContaining('".claude/skills/s/extra.md"'),
    ]);
  });

  it("asks the repository about a pin once, whichever agents share it, and only for stale files", async () => {
    const sources = [
      claudeUserSource,
      source({ source: "owner/repo", agent: "gemini", scope: "user" }),
      source({ source: "owner/repo", agent: "cursor", scope: "user" }),
    ];
    await updateDroppingExtraFiles({ skills: ["s"], sources });

    expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(false);
    expect(await fileExists(join(homeDir, ".gemini/skills/s/extra.md"))).toBe(false);
    expect(await fileExists(join(homeDir, ".cursor/skills/s/extra.md"))).toBe(false);
    expect(mockClientInstance.compareCommits).toHaveBeenCalledTimes(1);

    // Nothing stale this time: the pin is not checked at all.
    mockClientInstance.compareCommits.mockClear();
    await installGh({
      projectRoot: projectDir,
      sources,
      options: { update: true },
      logger: createMockLogger(),
    });
    expect(mockClientInstance.compareCommits).not.toHaveBeenCalled();
  });

  it("keeps the dropped files of an entry without a content_hash", async () => {
    const localLogger = await updateDroppingExtraFiles({
      skills: ["s"],
      sources: [claudeUserSource],
      edit: async () => {
        const lock = await readGhLock(projectDir);
        delete lock?.installations[0]?.content_hash;
        await writeGhLock({ projectRoot: projectDir, lock: lock! });
      },
    });

    expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(true);
    expect(messages(localLogger.debug)).toContainEqual(
      expect.stringContaining("the lock entry has no content_hash in rulesync's format"),
    );
  });

  it("keeps a listed path that is a directory, without failing the install", async () => {
    const localLogger = await updateDroppingExtraFiles({
      skills: ["s"],
      sources: [claudeUserSource],
      edit: async () => {
        await mkdir(join(homeDir, ".claude/skills/s/sub"), { recursive: true });
        await writeFileContent(join(homeDir, ".claude/skills/s/sub/keep.md"), "keep\n");
        const lock = await readGhLock(projectDir);
        lock?.installations[0]?.deployed_files.push(".claude/skills/s/sub");
        await writeGhLock({ projectRoot: projectDir, lock: lock! });
      },
    });

    expect(await readFileContent(join(homeDir, ".claude/skills/s/sub/keep.md"))).toBe("keep\n");
    expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(true);
    expect(messages(localLogger.debug)).toContainEqual(
      expect.stringContaining('".claude/skills/s/sub" is not a regular file'),
    );
    expect(messages(localLogger.warn)).toContainEqual(
      expect.stringContaining('".claude/skills/s/extra.md", ".claude/skills/s/sub".'),
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the dropped files of a skill with a file it cannot read, without failing the install",
    async () => {
      const extra = join(homeDir, ".claude/skills/s/extra.md");
      try {
        const localLogger = await updateDroppingExtraFiles({
          skills: ["s"],
          sources: [claudeUserSource],
          edit: () => chmod(extra, 0o000),
        });

        expect(await fileExists(extra)).toBe(true);
        expect(messages(localLogger.debug)).toContainEqual(
          expect.stringContaining('".claude/skills/s/extra.md" could not be read'),
        );
        expect(messages(localLogger.warn)).toContainEqual(
          expect.stringContaining('".claude/skills/s/extra.md"'),
        );
      } finally {
        await chmod(extra, 0o644);
      }
    },
  );

  it("reads nothing from the home directory for a config without user-scope sources", async () => {
    setupSkillTree("s", { "SKILL.md": "# s\n", "extra.md": "extra\n" });
    await installGh({ projectRoot: projectDir, sources: [claudeUserSource], logger });
    getHomeDirectoryMock.mockImplementation(() => {
      throw new Error("no home directory");
    });

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: projectDir,
      sources: [source({ source: "owner/repo", agent: "claude-code" })],
      logger: localLogger,
    });

    expect(await fileExists(join(projectDir, ".claude/skills/s/SKILL.md"))).toBe(true);
    getHomeDirectoryMock.mockReturnValue(homeDir);
    expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(true);
    expect(messages(localLogger.warn)).toContainEqual(
      expect.stringContaining("the source is no longer installed at user scope"),
    );
  });

  it("removes the old file after an upstream rename that only changes letter case", async () => {
    setupSkillTree("s", { "SKILL.md": "# s\n", "Guide.md": "old guide\n" });
    await installGh({ projectRoot: projectDir, sources: [claudeUserSource], logger });
    setupSkillTree("s", { "SKILL.md": "# s\n", "guide.md": "new guide\n" });

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: projectDir,
      sources: [claudeUserSource],
      options: { update: true },
      logger: localLogger,
    });

    const skillDir = join(homeDir, ".claude/skills/s");
    expect(await readFileContent(join(skillDir, "guide.md"))).toBe("new guide\n");
    // A case-sensitive file system keeps Guide.md and guide.md apart, and
    // Guide.md must go; a case-insensitive one has one file, which stays.
    const guides = (await readdir(skillDir)).filter((name) => name.toLowerCase() === "guide.md");
    expect(guides).toHaveLength(1);
    expect(localLogger.warn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "does not remove a stale file through a directory linked into the skill after the check",
    async () => {
      setupSkillTree("s", { "SKILL.md": "# s\n", "refs/old.md": "old\n" });
      await installGh({ projectRoot: projectDir, sources: [claudeUserSource], logger });
      const outside = join(homeDir, "outside");
      await writeFileContent(join(outside, "old.md"), "the user's own\n");

      // The entry passes the check made before the update; while the update
      // is fetched, the skill's refs directory becomes a link to a directory
      // the user keeps elsewhere.
      setupSkillTree("s", { "SKILL.md": "# s\n" });
      const fetchContent = mockClientInstance.getFileContent.getMockImplementation();
      mockClientInstance.getFileContent.mockImplementation(async (...args: unknown[]) => {
        const refs = join(homeDir, ".claude/skills/s/refs");
        if (!(await lstat(refs)).isSymbolicLink()) {
          await rm(refs, { recursive: true });
          await symlink(outside, refs);
        }
        return fetchContent(...args);
      });

      const localLogger = createMockLogger();
      await installGh({
        projectRoot: projectDir,
        sources: [claudeUserSource],
        options: { update: true },
        logger: localLogger,
      });

      expect(await readFileContent(join(outside, "old.md"))).toBe("the user's own\n");
      expect(messages(localLogger.warn)).toContainEqual(
        expect.stringMatching(
          /^Refusing to remove stale gh file "\.claude\/skills\/s\/refs\/old\.md": Refusing to follow a symbolic link/,
        ),
      );
    },
  );

  it("reads back the ref of a provenance block prepended to invalid frontmatter (tag 1.0)", async () => {
    const release = { tag_name: "1.0", name: "1.0", prerelease: false, draft: false, assets: [] };
    mockClientInstance.getLatestRelease.mockResolvedValue(release);
    mockClientInstance.getReleaseByTag.mockResolvedValue(release);
    // A list is not a frontmatter mapping, so a fresh provenance block is
    // prepended to it.
    const skillMd = "---\n- not a mapping\n---\n# s\n";
    setupSkillTree("s", { "SKILL.md": skillMd, "extra.md": "extra\n" });
    await installGh({ projectRoot: projectDir, sources: [claudeUserSource], logger });
    const deployed = await readFileContent(join(homeDir, ".claude/skills/s/SKILL.md"));
    expect(deployed).toContain("ref: '1.0'");

    setupSkillTree("s", { "SKILL.md": skillMd });
    await installGh({
      projectRoot: projectDir,
      sources: [claudeUserSource],
      options: { update: true },
      logger,
    });

    expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(false);
  });

  describe("the pin of a source's entries", () => {
    const userSource = (overrides: Partial<SourceEntry>) =>
      source({ source: "owner/repo", agent: "claude-code", scope: "user", ...overrides });

    // A commit SHA resolves to itself, v1 and v2 to commits of their own.
    const commitOf = (ref: string) =>
      ref === "v1"
        ? "1".repeat(40)
        : ref === "v2"
          ? "2".repeat(40)
          : /^[0-9a-f]{40}$/.test(ref)
            ? ref
            : VALID_SHA;
    // The tags of the repository; `old-branch` and the SHAs are not refs.
    const tagCommits: Record<string, string> = {
      "tags/v1": "1".repeat(40),
      "tags/2024": "4".repeat(40),
    };

    beforeEach(() => {
      mockClientInstance.resolveRefToSha.mockImplementation(
        async (_o: string, _r: string, ref: string) => commitOf(ref),
      );
      mockClientInstance.getRefCommitSha.mockImplementation(
        async ({ ref }: { ref: string }) => tagCommits[ref],
      );
      // `old-branch` was deleted since it was installed.
      mockClientInstance.compareCommits.mockImplementation(async ({ base }: { base: string }) => {
        if (base === "old-branch") {
          throw makeNotFound();
        }
        return "identical";
      });
    });

    it.each([
      { run: "plain", options: {} },
      { run: "--update", options: { update: true } },
    ])(
      "cleans up a source declared twice for one agent at different refs ($run)",
      async ({ options }) => {
        const sources = [
          userSource({ ref: "v1", skills: ["a"] }),
          userSource({ ref: "v2", skills: ["b"] }),
        ];
        const localLogger = await updateDroppingExtraFiles({
          skills: ["a", "b"],
          sources,
          options,
        });

        expect(await fileExists(join(homeDir, ".claude/skills/a/extra.md"))).toBe(false);
        expect(await fileExists(join(homeDir, ".claude/skills/b/extra.md"))).toBe(false);
        expect(localLogger.warn).not.toHaveBeenCalled();
      },
    );

    const sha1 = "a1".repeat(20);
    const sha2 = "b2".repeat(20);
    it.each([
      // Checked as rulesync resolved it: against the release it used.
      { change: "none -> main", from: undefined, to: "main", base: "v1.0.0" },
      // Tags of the repository: against the commit each tag points to.
      { change: "v1 -> v2", from: "v1", to: "v2", base: "1".repeat(40) },
      { change: "2024 -> 2025", from: "2024", to: "2025", base: "4".repeat(40) },
      // Not refs of the repository: against its default branch.
      { change: "<sha1> -> <sha2>", from: sha1, to: sha2, base: "main" },
      { change: "deleted old-branch -> main", from: "old-branch", to: "main", base: "main" },
    ])("still cleans up after the declared ref changed ($change)", async ({ from, to, base }) => {
      const localLogger = await updateDroppingExtraFiles({
        skills: ["s"],
        sources: [userSource(from === undefined ? {} : { ref: from })],
        nextSources: [userSource({ ref: to })],
        options: {},
      });

      expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(false);
      expect(localLogger.warn).not.toHaveBeenCalled();
      // The old pin was checked against the repository.
      expect(mockClientInstance.compareCommits).toHaveBeenCalledWith(
        expect.objectContaining({ base, head: from === undefined ? VALID_SHA : commitOf(from) }),
      );
    });
  });

  it("keeps a dropped file when the repository cannot be asked about a ref no longer declared", async () => {
    setupSkillTree("s", { "SKILL.md": "# s\n", "extra.md": "extra\n" });
    await installGh({
      projectRoot: projectDir,
      sources: [{ ...claudeUserSource, ref: "v1" }],
      logger,
    });
    setupSkillTree("s", { "SKILL.md": "# s\n" });
    mockClientInstance.getRefCommitSha.mockRejectedValue(new Error("fetch failed"));

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: projectDir,
      sources: [{ ...claudeUserSource, ref: "v2" }],
      logger: localLogger,
    });

    expect(await fileExists(join(homeDir, ".claude/skills/s/extra.md"))).toBe(true);
    expect(messages(localLogger.debug)).toContainEqual(
      expect.stringMatching(/\(ref "v1"\), but the repository could not be asked: .*fetch failed/),
    );
    expect(messages(localLogger.warn)).toContainEqual(
      expect.stringContaining("the repository did not confirm the pin"),
    );
  });

  it.skipIf(process.platform === "win32")(
    "removes a dropped file whose name holds a colon, an ordinary character outside Windows",
    async () => {
      setupSkillTree("s", { "SKILL.md": "# s\n", "a:b.md": "old\n" });
      await installGh({ projectRoot: projectDir, sources: [claudeUserSource], logger });
      setupSkillTree("s", { "SKILL.md": "# s\n" });

      const localLogger = createMockLogger();
      await installGh({
        projectRoot: projectDir,
        sources: [claudeUserSource],
        options: { update: true },
        logger: localLogger,
      });

      expect(await fileExists(join(homeDir, ".claude/skills/s/a:b.md"))).toBe(false);
      expect(localLogger.warn).not.toHaveBeenCalled();
    },
  );
});
