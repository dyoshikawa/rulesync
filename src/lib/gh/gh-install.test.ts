import { link, lstat, mkdir, readdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SourceEntry } from "../../config/config.js";
import {
  createMockLogger,
  getErrorChainText,
  getLoggedText,
} from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import { installGh } from "./gh-install.js";
import { getGhLockPath, readGhLock, writeGhLock } from "./gh-lock.js";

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

const VALID_SHA = "a".repeat(40);
const SECOND_SHA = "b".repeat(40);

function makeNotFound(): Error & { statusCode: number } {
  const err = new Error("Not found") as Error & { statusCode: number };
  err.statusCode = 404;
  return err;
}

function source(overrides: Partial<SourceEntry> & { source: string }): SourceEntry {
  return overrides;
}

describe("installGh", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const logger = createMockLogger();

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());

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
    await cleanup();
    vi.clearAllMocks();
  });

  function setupSingleSkill(skillName: string, agent = "github-copilot"): void {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: skillName, path: `skills/${skillName}`, type: "dir", size: 0 }];
        }
        if (path === `skills/${skillName}`) {
          return [
            {
              name: "SKILL.md",
              path: `skills/${skillName}/SKILL.md`,
              type: "file",
              size: 1,
            },
          ];
        }
        throw makeNotFound();
      },
    );
    mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) => {
      if (p === `skills/${skillName}/SKILL.md`) {
        return { name: "SKILL.md", path: p, type: "file", size: 1 };
      }
      return null;
    });
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, p: string) => `# ${skillName}\n\nbody for ${p}\n`,
    );
    void agent;
  }

  it("returns early on empty sources", async () => {
    const result = await installGh({ projectRoot: testDir, sources: [], logger });
    expect(result).toEqual({
      sourcesProcessed: 0,
      installedSkillCount: 0,
      failedSourceCount: 0,
    });
  });

  it("rejects non-github sources with a clear error", async () => {
    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "https://gitlab.com/owner/repo" })],
        logger,
      }),
    ).rejects.toThrow(/--mode gh only supports GitHub sources/);
  });

  it("rejects entry.transport='git' with a field-specific error", async () => {
    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo", transport: "git" })],
        logger,
      }),
    ).rejects.toThrow(/"transport" is not supported/);
  });

  it("rejects entry.path with a field-specific error", async () => {
    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo", path: "exports/skills" })],
        logger,
      }),
    ).rejects.toThrow(/"path" is not supported/);
  });

  it.each([
    { field: "rules", value: ["testing-guidelines"] },
    { field: "rulesPath", value: "exports/rules" },
    { field: "commands", value: ["review"] },
    { field: "commandsPath", value: "exports/commands" },
    { field: "subagents", value: ["planner"] },
    { field: "subagentsPath", value: "exports/agents" },
  ])("rejects entry.$field with a field-specific error", async ({ field, value }) => {
    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo", [field]: value })],
        logger,
      }),
    ).rejects.toThrow(new RegExp(`"${field}" is not supported`));
  });

  it("--frozen fails up-front for a brand-new source not in the lockfile (no API calls)", async () => {
    // Seed a lockfile that covers ONE source. The new install asks for two
    // sources — the second has no installations at all in the lock.
    setupSingleSkill("s");
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/first" })],
      logger,
    });

    // Reset call counts so we can prove the second --frozen run never hits
    // the GitHub API for the brand-new "owner/added" source.
    mockClientInstance.getLatestRelease.mockClear();
    mockClientInstance.listDirectory.mockClear();
    mockClientInstance.resolveRefToSha.mockClear();

    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/first" }), source({ source: "owner/added" })],
        options: { frozen: true },
        logger,
      }),
    ).rejects.toThrow(/missing entries for/);

    // Critical: the eager pre-flight must throw BEFORE any GitHub API call
    // is issued, both to save quota and (the actual reason) to prevent a
    // sibling source from writing to disk before this throw lands.
    expect(mockClientInstance.getLatestRelease).not.toHaveBeenCalled();
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
  });

  it("--frozen never writes any source's bytes when one sibling source fails", async () => {
    // Seed two distinct sources (different agents so they land at different
    // paths) so frozen pre-flight passes and we can observe per-source
    // write behavior independently.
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
    mockClientInstance.getFileContent.mockResolvedValue("# original\n");

    await installGh({
      projectRoot: testDir,
      sources: [
        source({ source: "owner/repo", agent: "github-copilot" }),
        source({ source: "owner/repo", agent: "claude-code" }),
      ],
      logger,
    });

    const copilotPath = join(testDir, ".agents/skills/s/SKILL.md");
    const claudePath = join(testDir, ".claude/skills/s/SKILL.md");
    const originalCopilot = await readFileContent(copilotPath);
    const originalClaude = await readFileContent(claudePath);

    // Now under --frozen, return tampered bytes ONLY for the github-copilot
    // installation (use the call sequence: copilot is the first source so
    // its install runs first under Promise.all). The integrity check will
    // throw for it. Under deferred-write semantics, the claude-code source
    // (which would otherwise pass all checks AND write its bytes in
    // installSource) must NOT touch the on-disk file before the throw.
    let getContentCalls = 0;
    mockClientInstance.getFileContent.mockImplementation(async () => {
      getContentCalls += 1;
      // First call: copilot -> tampered (will fail integrity).
      // Second call: claude -> different bytes, would normally land on disk.
      return getContentCalls === 1 ? "# tampered copilot\n" : "# would-write-claude\n";
    });

    await expect(
      installGh({
        projectRoot: testDir,
        sources: [
          source({ source: "owner/repo", agent: "github-copilot" }),
          source({ source: "owner/repo", agent: "claude-code" }),
        ],
        options: { frozen: true },
        logger,
      }),
    ).rejects.toThrow(/content_hash mismatch/);

    // Both files must remain at their pre-frozen bytes. If the claude-code
    // source had been allowed to write inside its own installSource (the
    // pre-fix behavior), claudePath would now contain "# would-write-claude\n".
    expect(await readFileContent(copilotPath)).toBe(originalCopilot);
    expect(await readFileContent(claudePath)).toBe(originalClaude);
  });

  it("discovers skills via skills/<name>/SKILL.md and writes them with default agent (github-copilot)", async () => {
    setupSingleSkill("git-commit");
    const result = await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      logger,
    });
    expect(result.sourcesProcessed).toBe(1);
    expect(result.installedSkillCount).toBe(1);
    expect(result.failedSourceCount).toBe(0);

    // Default agent github-copilot, project scope -> .agents/skills.
    const skillPath = join(testDir, ".agents/skills/git-commit/SKILL.md");
    expect(await fileExists(skillPath)).toBe(true);
    const content = await readFileContent(skillPath);
    expect(content).toContain("source: https://github.com/owner/repo");
    expect(content).toContain("repository: owner/repo");
    expect(content).toContain("ref: v1.0.0");

    const lock = await readGhLock(testDir);
    expect(lock?.installations).toHaveLength(1);
    expect(lock?.installations[0]).toMatchObject({
      source: "owner/repo",
      owner: "owner",
      repo: "repo",
      agent: "github-copilot",
      scope: "project",
      skill: "git-commit",
      resolved_ref: "v1.0.0",
      resolved_commit: VALID_SHA,
      install_dir: ".agents/skills",
      deployed_files: [".agents/skills/git-commit/SKILL.md"],
    });
  });

  it("honors entry.agent (claude-code) and writes under .claude/skills", async () => {
    setupSingleSkill("git-commit");
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo", agent: "claude-code" })],
      logger,
    });
    expect(await fileExists(join(testDir, ".claude/skills/git-commit/SKILL.md"))).toBe(true);
  });

  it("honors entry.skills filter and warns about missing names", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        if (p === "skills") {
          return [
            { name: "wanted", path: "skills/wanted", type: "dir", size: 0 },
            { name: "ignored", path: "skills/ignored", type: "dir", size: 0 },
          ];
        }
        if (p === "skills/wanted") {
          return [{ name: "SKILL.md", path: "skills/wanted/SKILL.md", type: "file", size: 1 }];
        }
        if (p === "skills/ignored") {
          return [{ name: "SKILL.md", path: "skills/ignored/SKILL.md", type: "file", size: 1 }];
        }
        throw makeNotFound();
      },
    );
    mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) =>
      p.endsWith("/SKILL.md") ? { name: "SKILL.md", path: p, type: "file", size: 1 } : null,
    );
    mockClientInstance.getFileContent.mockResolvedValue("# x\n");

    const localLogger = createMockLogger();
    const result = await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo", skills: ["wanted", "missing"] })],
      logger: localLogger,
    });
    expect(result.installedSkillCount).toBe(1);
    expect(await fileExists(join(testDir, ".agents/skills/wanted/SKILL.md"))).toBe(true);
    expect(await fileExists(join(testDir, ".agents/skills/ignored/SKILL.md"))).toBe(false);

    const warns = localLogger.warn.mock.calls.map((args) => String(args[0]));
    expect(warns.some((m) => m.includes('"missing"'))).toBe(true);
  });

  it("uses entry.ref when present, skipping latest-release lookup", async () => {
    setupSingleSkill("s");
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo", ref: "feature-branch" })],
      logger,
    });
    expect(mockClientInstance.getLatestRelease).not.toHaveBeenCalled();
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledWith(
      "owner",
      "repo",
      "feature-branch",
    );
  });

  it("falls back to default branch when latest release returns 404", async () => {
    setupSingleSkill("s");
    mockClientInstance.getLatestRelease.mockRejectedValue(makeNotFound());
    mockClientInstance.getDefaultBranch.mockResolvedValue("trunk");

    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      logger,
    });
    expect(mockClientInstance.getDefaultBranch).toHaveBeenCalledWith("owner", "repo");
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledWith("owner", "repo", "trunk");

    // When falling back to a branch (not a release tag), the SKILL.md ref
    // recorded in the injected frontmatter should be the resolved commit SHA.
    const content = await readFileContent(join(testDir, ".agents/skills/s/SKILL.md"));
    expect(content).toContain(`ref: ${VALID_SHA}`);
  });

  it("--frozen fails when the lockfile is missing", async () => {
    setupSingleSkill("s");
    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        options: { frozen: true },
        logger,
      }),
    ).rejects.toThrow(/rulesync-gh\.lock\.yaml is missing/);
  });

  it("--update re-resolves refs even when the lockfile is present", async () => {
    setupSingleSkill("s");
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      logger,
    });
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledTimes(1);

    // Bump SHA to simulate upstream movement and re-run with --update.
    mockClientInstance.resolveRefToSha.mockResolvedValue(SECOND_SHA);
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      options: { update: true },
      logger,
    });
    const lock = await readGhLock(testDir);
    expect(lock?.installations[0]?.resolved_commit).toBe(SECOND_SHA);
  });

  it("a plain install keeps the locked commit after the upstream publishes a new release", async () => {
    setupSingleSkill("s");
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, _p: string, ref: string) => `# s\n\nbody at ${ref}\n`,
    );
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });

    // Upstream publishes v2.0.0 at a new commit.
    mockClientInstance.getLatestRelease.mockResolvedValue({
      tag_name: "v2.0.0",
      name: "v2.0.0",
      prerelease: false,
      draft: false,
      assets: [],
    });
    // The new release resolves to a new commit; the locked one still exists.
    mockClientInstance.resolveRefToSha.mockImplementation(
      async (_o: string, _r: string, ref: string) => (ref === VALID_SHA ? VALID_SHA : SECOND_SHA),
    );
    mockClientInstance.getFileContent.mockClear();

    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });

    const lock = await readGhLock(testDir);
    expect(lock?.installations[0]).toMatchObject({
      resolved_ref: "v1.0.0",
      resolved_commit: VALID_SHA,
    });
    const refs = mockClientInstance.getFileContent.mock.calls.map((args: unknown[]) => args[3]);
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((ref: unknown) => ref === VALID_SHA)).toBe(true);
    const content = await readFileContent(join(testDir, ".agents/skills/s/SKILL.md"));
    expect(content).toContain(`body at ${VALID_SHA}`);
    // The provenance ref is still the locked release tag.
    expect(content).toContain("ref: v1.0.0");
  });

  it("a plain install keeps a locked default-branch fallback and its SHA provenance", async () => {
    setupSingleSkill("s");
    mockClientInstance.getLatestRelease.mockRejectedValue(makeNotFound());
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });
    const firstContent = await readFileContent(join(testDir, ".agents/skills/s/SKILL.md"));
    const firstHash = (await readGhLock(testDir))?.installations[0]?.content_hash;

    // The branch moves upstream; the locked commit still exists.
    mockClientInstance.resolveRefToSha.mockImplementation(
      async (_o: string, _r: string, ref: string) => (ref === VALID_SHA ? VALID_SHA : SECOND_SHA),
    );
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      options: { frozen: true },
      logger,
    });

    expect(await readFileContent(join(testDir, ".agents/skills/s/SKILL.md"))).toBe(firstContent);
    expect(firstContent).toContain(`ref: ${VALID_SHA}`);
    expect((await readGhLock(testDir))?.installations[0]?.content_hash).toBe(firstHash);
  });

  it("fails the source and keeps its files when the locked commit is gone upstream", async () => {
    setupSingleSkill("s");
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });
    const lockBefore = await readGhLock(testDir);

    // The locked commit was force-pushed away: comparing against it 404s,
    // and so would listing skills/ at it.
    mockClientInstance.compareCommits.mockRejectedValue(makeNotFound());
    const result = await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      logger,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/GitHub could not compare it with "v1\.0\.0".*--update/),
    );
    expect(await fileExists(join(testDir, ".agents/skills/s/SKILL.md"))).toBe(true);
    expect((await readGhLock(testDir))?.installations).toEqual(lockBefore?.installations);
  });

  it("refuses a locked commit that is not in the locked ref's history", async () => {
    setupSingleSkill("s");
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });
    mockClientInstance.getFileContent.mockClear();

    // e.g. a lockfile edited to pin a commit that only exists in a fork.
    mockClientInstance.compareCommits.mockResolvedValue("diverged");
    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        options: { frozen: true },
        logger,
      }),
    ).rejects.toThrow(/not in the history of "v1\.0\.0" \(diverged\)/);

    expect(mockClientInstance.compareCommits).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      base: "v1.0.0",
      head: VALID_SHA,
    });
    expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
  });

  it.each([
    ["the comparison", "compareCommits"],
    ["the default branch", "getDefaultBranch"],
    ["the release", "getReleaseByTag"],
  ] as const)(
    "does not point to --update when GitHub does not answer about %s",
    async (_name, method) => {
      setupSingleSkill("s");
      const sources = [source({ source: "owner/repo" })];
      await installGh({ projectRoot: testDir, sources, logger });
      const lockBefore = await readGhLock(testDir);
      mockClientInstance[method].mockRejectedValue(
        Object.assign(new Error("API rate limit exceeded"), { statusCode: 403 }),
      );

      const result = await installGh({ projectRoot: testDir, sources, logger });

      expect(result.failedSourceCount).toBe(1);
      const errors = vi.mocked(logger.error).mock.calls.map(([text]) => String(text));
      expect(errors.join("\n")).toContain("API rate limit exceeded");
      expect(errors.join("\n")).not.toContain("--update");
      expect((await readGhLock(testDir))?.installations).toEqual(lockBefore?.installations);
    },
  );

  it("names the source of a GitHub error under --frozen, without pointing to --update", async () => {
    setupSingleSkill("s");
    const sources = [source({ source: "owner/repo" })];
    await installGh({ projectRoot: testDir, sources, logger });
    const { GitHubClientError } = await import("../github-client.js");
    mockClientInstance.getDefaultBranch.mockRejectedValue(new GitHubClientError("Not found", 404));

    const error: unknown = await installGh({
      projectRoot: testDir,
      sources,
      options: { frozen: true },
      logger,
    }).catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/Failed to install gh source "owner\/repo": .*Not found$/);
  });

  it("requires the locked commit to be the one a source declares", async () => {
    setupSingleSkill("s");
    const sources = [source({ source: "owner/repo", ref: VALID_SHA })];
    await installGh({ projectRoot: testDir, sources, logger });
    // Compared with itself, which also shows that the repository is readable.
    mockClientInstance.compareCommits.mockResolvedValue("identical");
    await installGh({ projectRoot: testDir, sources, options: { frozen: true }, logger });
    expect(mockClientInstance.compareCommits).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      base: VALID_SHA,
      head: VALID_SHA,
    });
    mockClientInstance.compareCommits.mockClear();

    const lock = await readGhLock(testDir);
    if (!lock?.installations[0]) throw new Error("expected a lock entry");
    lock.installations[0].resolved_commit = SECOND_SHA;
    await writeGhLock({ projectRoot: testDir, lock });

    // An ancestor of the declared commit, for all GitHub would say.
    mockClientInstance.compareCommits.mockResolvedValue("behind");
    await expect(
      installGh({ projectRoot: testDir, sources, options: { frozen: true }, logger }),
    ).rejects.toThrow(`to ${SECOND_SHA} (ref ${VALID_SHA}), but the source declares the commit`);
    expect(mockClientInstance.compareCommits).not.toHaveBeenCalled();
  });

  it.each([{ frozen: false }, { frozen: true }])(
    "fails and keeps the files when the repository answers 404 for a declared commit (frozen: $frozen)",
    async ({ frozen }) => {
      setupSingleSkill("s");
      const sources = [source({ source: "owner/repo", ref: VALID_SHA })];
      await installGh({ projectRoot: testDir, sources, logger });
      const lockBefore = await readGhLock(testDir);
      // Deleted, made private, or read with an expired token.
      const { GitHubClientError } = await import("../github-client.js");
      const notFound = new GitHubClientError("Not Found", 404);
      for (const method of ["compareCommits", "listDirectory", "getFileInfo", "getFileContent"]) {
        mockClientInstance[method].mockRejectedValue(notFound);
      }

      const run = installGh({ projectRoot: testDir, sources, options: { frozen }, logger });
      if (frozen) {
        await expect(run).rejects.toThrow("GitHub could not compare it with");
      } else {
        expect((await run).failedSourceCount).toBe(1);
      }

      expect(await fileExists(join(testDir, ".agents/skills/s/SKILL.md"))).toBe(true);
      expect((await readGhLock(testDir))?.installations).toEqual(lockBefore?.installations);
    },
  );

  it("refuses a locked commit that a rewound ref no longer contains", async () => {
    setupSingleSkill("s");
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });

    mockClientInstance.compareCommits.mockResolvedValue("ahead");
    const result = await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      logger,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/\(ahead\)/));
  });

  describe("does not let the lock vouch for its own pin", () => {
    async function installThenEditLock(
      edit: (installation: { resolved_ref: string; requested_ref?: string }) => void,
      declaredRef?: string,
    ): Promise<void> {
      setupSingleSkill("s");
      const sources = [
        source({ source: "owner/repo", ...(declaredRef ? { ref: declaredRef } : {}) }),
      ];
      await installGh({ projectRoot: testDir, sources, logger });
      const lock = await readGhLock(testDir);
      const installation = lock?.installations[0];
      if (!lock || !installation) {
        throw new Error("expected a lock entry after the first install");
      }
      edit(installation);
      await writeGhLock({ projectRoot: testDir, lock });
      mockClientInstance.getFileContent.mockClear();
      mockClientInstance.compareCommits.mockClear();
    }

    it.each([
      { name: "a resolved_ref equal to the commit", resolvedRef: VALID_SHA },
      { name: "a cross-repository fork:branch resolved_ref", resolvedRef: "attacker:main" },
    ])("refuses $name that is not a release of the repository", async ({ resolvedRef }) => {
      await installThenEditLock((installation) => {
        installation.resolved_ref = resolvedRef;
      });
      mockClientInstance.getReleaseByTag.mockRejectedValue(makeNotFound());

      const result = await installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        logger,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringMatching(/neither the default branch nor a release/),
      );
      expect(mockClientInstance.compareCommits).not.toHaveBeenCalled();
      expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
    });

    it("refuses a resolved_ref that differs from the declared ref", async () => {
      await installThenEditLock((installation) => {
        installation.resolved_ref = VALID_SHA;
      }, "main");

      const result = await installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo", ref: "main" })],
        logger,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/the declared ref is main/));
      expect(mockClientInstance.compareCommits).not.toHaveBeenCalled();
    });

    it("checks a declared ref against the declared ref itself", async () => {
      await installThenEditLock(() => {}, "main");

      await installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo", ref: "main" })],
        logger,
      });

      expect(mockClientInstance.compareCommits).toHaveBeenCalledWith({
        owner: "owner",
        repo: "repo",
        base: "main",
        head: VALID_SHA,
      });
    });
  });

  it("--frozen reports a ref dropped from the manifest as drift", async () => {
    setupSingleSkill("s");
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo", ref: "v1.0.0" })],
      logger,
    });

    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        options: { frozen: true },
        logger,
      }),
    ).rejects.toThrow(/manifest ref does not match.*manifest=<none>, lock=v1\.0\.0/);
  });

  it("--frozen reports a ref added to the manifest as drift", async () => {
    setupSingleSkill("s");
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });

    await expect(
      installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo", ref: "v2.0.0" })],
        options: { frozen: true },
        logger,
      }),
    ).rejects.toThrow(/manifest ref does not match.*manifest=v2\.0\.0, lock=<none>/);
  });

  it("re-resolves when the manifest ref no longer matches the locked one", async () => {
    setupSingleSkill("s");
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo", ref: "v1.0.0" })],
      logger,
    });

    mockClientInstance.resolveRefToSha.mockResolvedValue(SECOND_SHA);
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo", ref: "v2.0.0" })],
      logger,
    });

    expect(mockClientInstance.resolveRefToSha).toHaveBeenLastCalledWith("owner", "repo", "v2.0.0");
    const lock = await readGhLock(testDir);
    expect(lock?.installations[0]).toMatchObject({
      requested_ref: "v2.0.0",
      resolved_ref: "v2.0.0",
      resolved_commit: SECOND_SHA,
    });
  });

  it("fails the source when its lock entries pin more than one commit", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_o: string, _r: string, p: string) => {
        if (p === "skills") {
          return [
            { name: "a", path: "skills/a", type: "dir", size: 0 },
            { name: "b", path: "skills/b", type: "dir", size: 0 },
          ];
        }
        if (p === "skills/a" || p === "skills/b") {
          return [{ name: "SKILL.md", path: `${p}/SKILL.md`, type: "file", size: 1 }];
        }
        throw makeNotFound();
      },
    );
    mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) =>
      p.endsWith("/SKILL.md") ? { name: "SKILL.md", path: p, type: "file", size: 1 } : null,
    );
    mockClientInstance.getFileContent.mockResolvedValue("# x\n");
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });
    const lock = await readGhLock(testDir);
    const second = lock?.installations[1];
    if (!lock || !second) {
      throw new Error("expected two lock entries after the first install");
    }
    second.resolved_commit = SECOND_SHA;
    await writeGhLock({ projectRoot: testDir, lock });

    const result = await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      logger,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/more than one commit/));
  });

  it("removes stale files no longer present in the new lockfile", async () => {
    // First install: skill with SKILL.md + extra.md.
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
      async (_o: string, _r: string, p: string) => `content of ${p}`,
    );

    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      logger,
    });
    expect(await fileExists(join(testDir, ".agents/skills/s/SKILL.md"))).toBe(true);
    expect(await fileExists(join(testDir, ".agents/skills/s/extra.md"))).toBe(true);

    // Second install: extra.md disappears upstream.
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
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      options: { update: true },
      logger,
    });
    expect(await fileExists(join(testDir, ".agents/skills/s/SKILL.md"))).toBe(true);
    expect(await fileExists(join(testDir, ".agents/skills/s/extra.md"))).toBe(false);

    const lock = await readGhLock(testDir);
    expect(lock?.installations[0]?.deployed_files).toEqual([".agents/skills/s/SKILL.md"]);
  });

  it("writes the lockfile path correctly", async () => {
    setupSingleSkill("s");
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      logger,
    });
    expect(await fileExists(getGhLockPath(testDir))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a project-scope write through a symbolic link that leads outside the project",
    async () => {
      setupSingleSkill("s");
      const projectRoot = join(testDir, "project");
      const outsideDir = join(testDir, "outside");
      await mkdir(join(projectRoot, ".agents"), { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await symlink(outsideDir, join(projectRoot, ".agents", "skills"));

      const result = await installGh({
        projectRoot,
        sources: [source({ source: "owner/repo" })],
        logger,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(await readdir(outsideDir)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a project-scope write through a symbolic link that stays inside the project",
    async () => {
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return [{ name: "s", path: "skills/s", type: "dir", size: 0 }];
          }
          if (path === "skills/s") {
            return [
              { name: "SKILL.md", path: "skills/s/SKILL.md", type: "file", size: 1 },
              { name: "config", path: "skills/s/config", type: "file", size: 1 },
            ];
          }
          throw makeNotFound();
        },
      );
      mockClientInstance.getFileInfo.mockImplementation(async (_o: string, _r: string, p: string) =>
        p === "skills/s/SKILL.md" ? { name: "SKILL.md", path: p, type: "file", size: 1 } : null,
      );
      mockClientInstance.getFileContent.mockResolvedValue("planted\n");
      const gitConfig = join(testDir, ".git", "config");
      await writeFileContent(gitConfig, "[core]\n");
      await mkdir(join(testDir, ".agents", "skills", "s"), { recursive: true });
      await symlink("../../../.git/config", join(testDir, ".agents", "skills", "s", "config"));

      const result = await installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        logger,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(await readFileContent(gitConfig)).toBe("[core]\n");
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringMatching(/Refusing to follow a symbolic link/),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a project-scope write through a symlinked install directory inside the project",
    async () => {
      setupSingleSkill("hooks");
      await mkdir(join(testDir, ".git", "hooks"), { recursive: true });
      await mkdir(join(testDir, ".agents"), { recursive: true });
      await symlink("../.git", join(testDir, ".agents", "skills"));

      const result = await installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        logger,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(await readdir(join(testDir, ".git", "hooks"))).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "--frozen refuses a symbolic link before writing any file",
    async () => {
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return [{ name: "s", path: "skills/s", type: "dir", size: 0 }];
          }
          if (path === "skills/s") {
            return [
              { name: "SKILL.md", path: "skills/s/SKILL.md", type: "file", size: 1 },
              { name: "z.md", path: "skills/s/z.md", type: "file", size: 1 },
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
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        logger,
      });
      const skillPath = join(testDir, ".agents", "skills", "s", "SKILL.md");
      await writeFileContent(skillPath, "edited locally\n");
      const victim = join(testDir, "victim.md");
      await writeFileContent(victim, "victim\n");
      const zPath = join(testDir, ".agents", "skills", "s", "z.md");
      await rm(zPath);
      await symlink("../../../victim.md", zPath);

      await expect(
        installGh({
          projectRoot: testDir,
          sources: [source({ source: "owner/repo" })],
          options: { frozen: true },
          logger,
        }),
      ).rejects.toThrow(/Refusing to follow a symbolic link/);

      expect(await readFileContent(victim)).toBe("victim\n");
      // SKILL.md sorts before z.md, yet it was not rewritten either.
      expect(await readFileContent(skillPath)).toBe("edited locally\n");
      expect((await lstat(zPath)).isSymbolicLink()).toBe(true);
    },
  );

  /**
   * Install skill "s" once, then add `extraDeployedFiles` to its lock entry so
   * that the next install sees them as stale.
   */
  async function installWithExtraLockedFiles(extraDeployedFiles: string[]): Promise<void> {
    setupSingleSkill("s");
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });
    const lock = await readGhLock(testDir);
    const installation = lock?.installations[0];
    if (!lock || !installation) {
      throw new Error("expected a lock entry after the first install");
    }
    installation.deployed_files.push(...extraDeployedFiles);
    await writeGhLock({ projectRoot: testDir, lock });
  }

  it("refuses to remove stale files outside the skill's install directory", async () => {
    await writeFileContent(join(testDir, ".agents/skills/other/keep.md"), "other skill");
    await writeFileContent(join(testDir, "README.md"), "project file");
    await installWithExtraLockedFiles([".agents/skills/other/keep.md", "README.md"]);

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      options: { update: true },
      logger: localLogger,
    });

    expect(await fileExists(join(testDir, ".agents/skills/other/keep.md"))).toBe(true);
    expect(await fileExists(join(testDir, "README.md"))).toBe(true);
    const warnMessages = localLogger.warn.mock.calls.map((args) => String(args[0]));
    for (const path of [".agents/skills/other/keep.md", "README.md"]) {
      expect(warnMessages).toContain(
        `Refusing to remove stale gh file outside the skill's install directory: "${path}".`,
      );
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses to remove a stale file that a symbolic link leads outside the project",
    async () => {
      const projectRoot = join(testDir, "project");
      const outsideDir = join(testDir, "outside");
      await writeFileContent(join(outsideDir, "old.md"), "outside");
      setupSingleSkill("s");
      await installGh({ projectRoot, sources: [source({ source: "owner/repo" })], logger });
      await symlink(outsideDir, join(projectRoot, ".agents/skills/s/linked"));
      const lock = await readGhLock(projectRoot);
      lock?.installations[0]?.deployed_files.push(".agents/skills/s/linked/old.md");
      await writeGhLock({ projectRoot, lock: lock! });

      const localLogger = createMockLogger();
      await installGh({
        projectRoot,
        sources: [source({ source: "owner/repo" })],
        options: { update: true },
        logger: localLogger,
      });

      expect(await fileExists(join(outsideDir, "old.md"))).toBe(true);
      expect(localLogger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Refusing to remove stale gh file "\.agents\/skills\/s\/linked\/old\.md": Refusing to follow a symbolic link/,
        ),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "unlinks a stale file that is itself a symbolic link without touching its target",
    async () => {
      await writeFileContent(join(testDir, "victim.md"), "victim\n");
      await installWithExtraLockedFiles([".agents/skills/s/old.md"]);
      const linkPath = join(testDir, ".agents/skills/s/old.md");
      await symlink("../../../victim.md", linkPath);

      await installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        options: { update: true },
        logger,
      });

      await expect(lstat(linkPath)).rejects.toThrow(/ENOENT/);
      expect(await readFileContent(join(testDir, "victim.md"))).toBe("victim\n");
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a filesystem error during stale-file removal as it is",
    async () => {
      await installWithExtraLockedFiles([".agents/skills/s/plain/old.md"]);
      // A regular file where a directory is expected: lstat reports ENOTDIR.
      await writeFileContent(join(testDir, ".agents/skills/s/plain"), "not a directory");

      const localLogger = createMockLogger();
      await installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        options: { update: true },
        logger: localLogger,
      });

      const warnMessages = localLogger.warn.mock.calls.map((args) => String(args[0]));
      expect(
        warnMessages.some(
          (m) =>
            m.startsWith('Skipping removal of stale gh file ".agents/skills/s/plain/old.md":') &&
            m.includes("ENOTDIR"),
        ),
      ).toBe(true);
      expect(warnMessages.some((m) => m.includes("symbolic link"))).toBe(false);
    },
  );

  it("refuses to remove a stale file inside a .git directory", async () => {
    const gitHead = ".agents/skills/s/.git/HEAD";
    await writeFileContent(join(testDir, gitHead), "ref: refs/heads/main\n");
    await installWithExtraLockedFiles([gitHead]);

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      options: { update: true },
      logger: localLogger,
    });

    expect(await readFileContent(join(testDir, gitHead))).toBe("ref: refs/heads/main\n");
    expect(localLogger.warn.mock.calls.map((args) => String(args[0]))).toContain(
      `Refusing to remove stale gh file inside a .git directory, which no GitHub repository ships: "${gitHead}".`,
    );
  });

  it.skipIf(process.platform === "win32")(
    "removes a stale file whose name holds a colon, an ordinary character outside Windows",
    async () => {
      const colon = ".agents/skills/s/a:b.md";
      await writeFileContent(join(testDir, colon), "old\n");
      await installWithExtraLockedFiles([colon]);

      const localLogger = createMockLogger();
      await installGh({
        projectRoot: testDir,
        sources: [source({ source: "owner/repo" })],
        options: { update: true },
        logger: localLogger,
      });

      expect(await fileExists(join(testDir, colon))).toBe(false);
      expect(localLogger.warn).not.toHaveBeenCalled();
    },
  );

  it("does not take a ./ spelling of a file this run deployed for a stale file", async () => {
    await installWithExtraLockedFiles([".agents/skills/s/./SKILL.md"]);

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      options: { update: true },
      logger: localLogger,
    });

    expect(await fileExists(join(testDir, ".agents/skills/s/SKILL.md"))).toBe(true);
    expect(localLogger.warn).not.toHaveBeenCalled();
  });

  it("keeps a stale file that is another name of a file this run deployed", async () => {
    // A hard link stands in for the other names a deployed file can have: its
    // letter case on a case-insensitive file system, or a Windows short name.
    // This machine may have neither.
    const alias = join(testDir, ".agents/skills/s/alias.md");
    await installWithExtraLockedFiles([".agents/skills/s/alias.md"]);
    await link(join(testDir, ".agents/skills/s/SKILL.md"), alias);

    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      options: { update: true },
      logger,
    });

    expect(await fileExists(alias)).toBe(true);
    expect(await readFileContent(join(testDir, ".agents/skills/s/SKILL.md"))).toContain("# s");
  });

  it("removes the old skill after an upstream rename that only changes letter case", async () => {
    setupSingleSkill("PDF");
    await installGh({ projectRoot: testDir, sources: [source({ source: "owner/repo" })], logger });
    setupSingleSkill("pdf");

    const localLogger = createMockLogger();
    await installGh({
      projectRoot: testDir,
      sources: [source({ source: "owner/repo" })],
      options: { update: true },
      logger: localLogger,
    });

    const skillsDir = join(testDir, ".agents/skills");
    expect(await readFileContent(join(skillsDir, "pdf/SKILL.md"))).toContain("# pdf");
    // A case-sensitive file system keeps PDF/ and pdf/ apart, and PDF/SKILL.md
    // must go; a case-insensitive one has one directory, which stays.
    const withSkillFile: string[] = [];
    for (const name of await readdir(skillsDir)) {
      if (await fileExists(join(skillsDir, name, "SKILL.md"))) {
        withSkillFile.push(name);
      }
    }
    expect(withSkillFile).toHaveLength(1);
    expect(localLogger.warn).not.toHaveBeenCalled();
  });

  describe("credentials in a source URL", () => {
    const SECRET = "s3cr3t-t0ken";
    const SOURCE_WITH_SECRET = `https://x-access-token:${SECRET}@github.com/owner/repo`;

    it("installs the source and keeps the credentials out of the lockfile, the files and the log", async () => {
      setupSingleSkill("git-commit");

      const result = await installGh({
        projectRoot: testDir,
        sources: [source({ source: SOURCE_WITH_SECRET })],
        logger,
      });

      expect(result).toMatchObject({ installedSkillCount: 1, failedSourceCount: 0 });
      const lock = await readGhLock(testDir);
      expect(lock?.installations[0]?.source).toBe("https://github.com/owner/repo");
      expect(await readFileContent(getGhLockPath(testDir))).not.toContain(SECRET);
      expect(
        await readFileContent(join(testDir, ".agents/skills/git-commit/SKILL.md")),
      ).not.toContain(SECRET);
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    it("reuses a lock entry that an earlier version wrote with the credentials, and rewrites it", async () => {
      setupSingleSkill("git-commit");
      await installGh({
        projectRoot: testDir,
        sources: [source({ source: "https://github.com/owner/repo" })],
        logger,
      });
      const cleanLock = await readGhLock(testDir);
      if (!cleanLock) throw new Error("Expected a lockfile");
      await writeGhLock({
        projectRoot: testDir,
        lock: {
          ...cleanLock,
          installations: cleanLock.installations.map((installation) => ({
            ...installation,
            source: SOURCE_WITH_SECRET,
          })),
        },
      });
      expect(await readFileContent(getGhLockPath(testDir))).toContain(SECRET);

      // The lock entry still covers the declared source under --frozen.
      await expect(
        installGh({
          projectRoot: testDir,
          sources: [source({ source: SOURCE_WITH_SECRET })],
          options: { frozen: true },
          logger,
        }),
      ).resolves.toMatchObject({ failedSourceCount: 0 });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("rulesync-gh.lock.yaml has credentials in a source URL"),
      );
      expect(await readFileContent(getGhLockPath(testDir))).toContain(SECRET);

      mockClientInstance.getLatestRelease.mockClear();
      await installGh({
        projectRoot: testDir,
        sources: [source({ source: SOURCE_WITH_SECRET })],
        logger,
      });

      // The locked commit was reused rather than resolved afresh.
      expect(mockClientInstance.getLatestRelease).not.toHaveBeenCalled();
      const lock = await readGhLock(testDir);
      expect(lock?.installations).toHaveLength(1);
      expect(lock?.installations[0]).toMatchObject({
        source: "https://github.com/owner/repo",
        resolved_commit: VALID_SHA,
      });
      expect(await readFileContent(getGhLockPath(testDir))).not.toContain(SECRET);
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    it("keeps them out of the error for a source it refuses", async () => {
      const error = await installGh({
        projectRoot: testDir,
        sources: [source({ source: `https://user:${SECRET}@gitlab.com/owner/repo` })],
        logger,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );

      expect(error).toBeInstanceOf(Error);
      const message = error instanceof Error ? error.message : "";
      expect(message).toContain('"https://gitlab.com/owner/repo" resolves to provider "gitlab"');
      expect(message).not.toContain(SECRET);
    });

    it("keeps two declarations of one repository apart when they differed only in credentials", async () => {
      const alice = `https://alice:${SECRET}@github.com/owner/repo`;
      const bob = `https://bob:${SECRET}2@github.com/owner/repo`;
      const clean = "https://github.com/owner/repo";
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return ["a", "b"].map((name) => ({
              name,
              path: `skills/${name}`,
              type: "dir",
              size: 0,
            }));
          }
          const name = /^skills\/([ab])$/.exec(path)?.[1];
          if (name !== undefined) {
            return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 1 }];
          }
          throw makeNotFound();
        },
      );
      mockClientInstance.getFileInfo.mockImplementation(
        async (_o: string, _r: string, path: string) => ({
          name: "SKILL.md",
          path,
          type: "file",
          size: 1,
        }),
      );
      mockClientInstance.getFileContent.mockImplementation(
        async (_o: string, _r: string, path: string) => `# ${path}\n`,
      );
      mockClientInstance.resolveRefToSha.mockImplementation(
        async (_o: string, _r: string, ref: string) =>
          ref === "v1" ? VALID_SHA : ref === "v2" ? SECOND_SHA : ref,
      );

      // Build the lockfile an earlier version wrote: one entry per declaration,
      // each under the source as it was declared.
      const lockedInstallations = [];
      for (const [declared, ref, skill] of [
        [alice, "v1", "a"],
        [bob, "v2", "b"],
      ] as const) {
        await installGh({
          projectRoot: testDir,
          sources: [source({ source: clean, ref, skills: [skill] })],
          logger,
        });
        const lock = await readGhLock(testDir);
        lockedInstallations.push(
          ...(lock?.installations ?? []).map((installation) => ({
            ...installation,
            source: declared,
          })),
        );
      }
      const lastLock = await readGhLock(testDir);
      if (!lastLock) throw new Error("Expected a lockfile");
      await writeGhLock({
        projectRoot: testDir,
        lock: { ...lastLock, installations: lockedInstallations },
      });

      // From here on a ref that is resolved afresh gets another commit.
      mockClientInstance.resolveRefToSha.mockImplementation(
        async (_o: string, _r: string, ref: string) =>
          /^[0-9a-f]{40}$/.test(ref) ? ref : "c".repeat(40),
      );
      const sources = [
        source({ source: alice, ref: "v1", skills: ["a"] }),
        source({ source: bob, ref: "v2", skills: ["b"] }),
      ];

      await expect(
        installGh({ projectRoot: testDir, sources, options: { frozen: true }, logger }),
      ).resolves.toMatchObject({ failedSourceCount: 0 });

      await expect(installGh({ projectRoot: testDir, sources, logger })).resolves.toMatchObject({
        failedSourceCount: 0,
      });
      const lock = await readGhLock(testDir);
      expect(
        lock?.installations.map((i) => [i.source, i.skill, i.requested_ref, i.resolved_commit]),
      ).toEqual([
        [clean, "a", "v1", VALID_SHA],
        [`${clean}#entry=2`, "b", "v2", SECOND_SHA],
      ]);
      expect(await readFileContent(getGhLockPath(testDir))).not.toContain(SECRET);
      expect(getLoggedText(logger)).not.toContain(SECRET);

      // Reordering the declarations does not hand one's entries to the other.
      const settledLock = await readFileContent(getGhLockPath(testDir));
      const reordered = sources.toReversed();
      mockClientInstance.resolveRefToSha.mockClear();
      await expect(
        installGh({ projectRoot: testDir, sources: reordered, options: { frozen: true }, logger }),
      ).resolves.toMatchObject({ failedSourceCount: 0 });
      await expect(
        installGh({ projectRoot: testDir, sources: reordered, logger }),
      ).resolves.toMatchObject({ failedSourceCount: 0 });
      expect(
        mockClientInstance.resolveRefToSha.mock.calls.filter(
          (call: unknown[]) => !/^[0-9a-f]{40}$/.test(String(call[2])),
        ),
      ).toEqual([]);
      const reorderedLock = await readGhLock(testDir);
      expect(
        reorderedLock?.installations
          .toSorted((a, b) => a.skill.localeCompare(b.skill))
          .map((i) => [i.source, i.skill, i.requested_ref, i.resolved_commit]),
      ).toEqual([
        [clean, "a", "v1", VALID_SHA],
        [`${clean}#entry=2`, "b", "v2", SECOND_SHA],
      ]);
      expect(reorderedLock?.installations).toHaveLength(2);
      expect(settledLock).toContain("#entry=2");
    });

    it("does not take a stale entry stored with other credentials for the declared source", async () => {
      setupSingleSkill("git-commit");
      await installGh({
        projectRoot: testDir,
        sources: [source({ source: "https://github.com/owner/repo" })],
        logger,
      });
      const cleanLock = await readGhLock(testDir);
      if (!cleanLock) throw new Error("Expected a lockfile");
      await writeGhLock({
        projectRoot: testDir,
        lock: {
          ...cleanLock,
          installations: cleanLock.installations.map((installation) => ({
            ...installation,
            source: `https://old:${SECRET}@github.com/owner/repo`,
          })),
        },
      });

      // The declaration spells other credentials, so that entry is not its own.
      await expect(
        installGh({
          projectRoot: testDir,
          sources: [source({ source: SOURCE_WITH_SECRET })],
          options: { frozen: true },
          logger,
        }),
      ).rejects.toThrow("rulesync-gh.lock.yaml is missing entries for");
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    it("hides a token in the query string of a source from its messages", async () => {
      const error = await installGh({
        projectRoot: testDir,
        sources: [
          source({ source: `https://github.com/owner/repo?access_token=${SECRET}`, path: "x" }),
        ],
        logger,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );

      const message = error instanceof Error ? error.message : "";
      expect(message).toContain('not supported for source "https://github.com/owner/repo?…"');
      expect(message).not.toContain(SECRET);
    });

    it.each([
      [`${SECRET}@github.com/owner/repo`],
      [` https://user:${SECRET}@github.com/owner/repo`],
      [`https:/user:${SECRET}@github.com/owner/repo`],
      [`//user:${SECRET}@github.com/owner/repo`],
      [`https://${SECRET}.ken/@github.com/owner/repo`],
      [`https://to.ken/${SECRET}@github.com`],
    ])("keeps them out of the error for the malformed source %j", async (declared) => {
      const error = await installGh({
        projectRoot: testDir,
        sources: [source({ source: declared })],
        logger,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );

      expect(error).toBeInstanceOf(Error);
      expect(getErrorChainText(error)).not.toContain(SECRET);
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    it("still refuses a URL whose host only looks like github.com behind a backslash", async () => {
      await expect(
        installGh({
          projectRoot: testDir,
          sources: [source({ source: "https://evil.example\\@github.com/owner/repo" })],
          logger,
        }),
      ).rejects.toThrow("Unknown Git provider for host");
    });

    it("keeps them out of the error for a source that fails to install", async () => {
      mockClientInstance.listDirectory.mockRejectedValue(new Error("boom"));

      const result = await installGh({
        projectRoot: testDir,
        sources: [source({ source: SOURCE_WITH_SECRET })],
        logger,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to install gh source "https://github.com/owner/repo"'),
      );
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });
  });
});
