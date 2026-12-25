import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  FETCH_CONCURRENCY_LIMIT,
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  SOURCE_PREFETCH_CONCURRENCY_LIMIT,
} from "../constants/rulesync-paths.js";
import { createMockLogger, getLoggedText } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  applyFileMode,
  directoryExists,
  fileExists,
  listFilePathsRecursively,
  listSubdirectoryNames,
  readFileBuffer,
  readFileContent,
  removeDirectoryStrict as removeDirectory,
  removeFileStrict as removeFile,
  writeFileBuffer,
  writeFileContent,
} from "../utils/file.js";
import { computeRuleIntegrity, computeSkillIntegrity } from "./sources-lock.js";
import {
  getInstalledSourceFileNames,
  getInstalledSourceSkillNames,
  resolveAndFetchSources,
} from "./sources.js";

let mockClientInstance: any;

vi.mock("./github-client.js", () => ({
  GitHubClient: class MockGitHubClient {
    static resolveToken = vi.fn().mockReturnValue(undefined);

    getDefaultBranch(...args: any[]) {
      return mockClientInstance.getDefaultBranch(...args);
    }
    listDirectory(...args: any[]) {
      return mockClientInstance.listDirectory(...args);
    }
    getFileBuffer({
      owner,
      repo,
      file,
      ref,
    }: {
      owner: string;
      repo: string;
      file: { path: string };
      ref?: string;
    }) {
      return (mockClientInstance.getFileBuffer ?? mockClientInstance.getFileContent)(
        owner,
        repo,
        file.path,
        ref,
      );
    }
    getFileContent(...args: any[]) {
      return mockClientInstance.getFileContent(...args);
    }
    resolveRefToSha(...args: any[]) {
      return mockClientInstance.resolveRefToSha(...args);
    }
    listExecutablePaths(...args: any[]) {
      return mockClientInstance.listExecutablePaths(...args);
    }
    getFileInfo(...args: any[]) {
      return mockClientInstance.getFileInfo(...args);
    }
    compareCommits(...args: any[]) {
      return mockClientInstance.compareCommits(...args);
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

vi.mock("../utils/file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/file.js")>();
  // The strict variant answers the same question and only differs by throwing
  // on an unreadable path, so both exports share one mock and every existing
  // `vi.mocked(directoryExists)` setup keeps covering both call sites.
  const directoryExistsMock = vi.fn();
  return {
    ...actual,
    applyFileMode: vi.fn(),
    directoryExists: directoryExistsMock,
    directoryExistsStrict: directoryExistsMock,
    fileExists: vi.fn(),
    listFilePathsRecursively: vi.fn(),
    listSubdirectoryNames: vi.fn(),
    readFileBuffer: vi.fn(),
    readFileContent: vi.fn(),
    removeDirectoryStrict: vi.fn(),
    removeFileStrict: vi.fn(),
    writeFileBuffer: vi.fn(),
    writeFileContent: vi.fn(),
    assertDirectoryIfExists: vi.fn(),
    assertTreeContainsNoSymlinks: vi.fn(),
    assertWritablePathInsideRoot: vi.fn(),
  };
});

const logger = createMockLogger();

/**
 * The files written through the mocked `writeFileContent`, by absolute path.
 * The mocked `readFileContent` and `listFilePathsRecursively` read them back,
 * so a curated skill written by one install is what the next one verifies
 * against the lockfile integrity.
 */
const writtenFiles = new Map<string, string | Buffer>();

/**
 * Put a curated skill on the in-memory disk and return the integrity the
 * lockfile records for it.
 */
function seedCuratedSkill(params: {
  curatedDir: string;
  name: string;
  files?: Record<string, string>;
}): string {
  const files = params.files ?? { "SKILL.md": `# ${params.name}\n` };
  for (const [relativePath, content] of Object.entries(files)) {
    writtenFiles.set(join(params.curatedDir, params.name, relativePath), content);
  }
  return computeSkillIntegrity(Object.entries(files).map(([path, content]) => ({ path, content })));
}

/**
 * Write a rule the project holds itself. The local rules are read off the disk
 * rather than through a mocked lister, so the precedence they take over a
 * source's rule of the same name is decided by a file that is really there.
 */
async function writeLocalRule(params: { projectRoot: string; name: string }): Promise<void> {
  const { projectRoot, name } = params;
  const rulesDir = join(projectRoot, RULESYNC_RULES_RELATIVE_DIR_PATH);
  await mkdir(rulesDir, { recursive: true });
  await writeFile(join(rulesDir, `${name}.md`), `# ${name}\n`, "utf8");
}

vi.mock("./git-client.js", () => {
  class GitClientError extends Error {
    constructor(message: string, cause?: unknown) {
      super(message);
      this.name = "GitClientError";
      this.cause = cause;
    }
  }
  class GitRefError extends GitClientError {
    constructor(message: string, cause?: unknown) {
      super(message, cause);
      this.name = "GitRefError";
    }
  }
  return {
    GitClientError,
    GitRefError,
    GitCommitNotInHistoryError: class GitCommitNotInHistoryError extends GitRefError {
      constructor(message: string, cause?: unknown) {
        super(message, cause);
        this.name = "GitCommitNotInHistoryError";
      }
    },
    validateGitUrl: vi.fn(),
    validateRef: vi.fn(),
    checkGitAvailable: vi.fn(),
    resetGitCheck: vi.fn(),
    resolveDefaultRef: vi.fn(),
    resolveRefTarget: vi.fn(),
    resolveRefToSha: vi.fn(),
    fetchSkillFiles: vi.fn(),
  };
});

vi.mock("./npm-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./npm-client.js")>();
  return {
    ...actual,
    fetchPackument: vi.fn(),
    fetchTarball: vi.fn(),
    getPackumentVersionDist: vi.fn(),
    resolveNpmToken: vi.fn(),
    resolvePackumentVersion: vi.fn(),
    verifyTarballIntegrity: vi.fn(),
  };
});

vi.mock("./npm-tar.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./npm-tar.js")>();
  return {
    ...actual,
    extractPackageTarball: vi.fn(),
  };
});

vi.mock("./sources-lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sources-lock.js")>();
  return {
    ...actual,
    readLockFile: vi.fn().mockResolvedValue({ lockfileVersion: 1, sources: {} }),
    writeLockFile: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("./npm-sources-lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./npm-sources-lock.js")>();
  return {
    ...actual,
    readNpmLockFile: vi.fn().mockResolvedValue({ lockfileVersion: 1, sources: {} }),
    writeNpmLockFile: vi.fn().mockResolvedValue(undefined),
  };
});

describe("resolveAndFetchSources", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);

    mockClientInstance = {
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
      resolveRefToSha: vi.fn().mockResolvedValue("abc123def456"),
      listDirectory: vi.fn().mockResolvedValue([]),
      getFileContent: vi.fn().mockResolvedValue("file content"),
      listExecutablePaths: vi
        .fn()
        .mockResolvedValue({ paths: new Set(), symlinkPaths: new Set(), truncated: false }),
      compareCommits: vi.fn().mockResolvedValue("identical"),
    };

    // Default: no curated dir, no local skills
    vi.mocked(directoryExists).mockResolvedValue(false);
    vi.mocked(fileExists).mockResolvedValue(false);
    vi.mocked(listSubdirectoryNames).mockResolvedValue([]);
    writtenFiles.clear();
    vi.mocked(readFileBuffer).mockImplementation(async (path) =>
      Buffer.from(writtenFiles.get(path) ?? ""),
    );
    vi.mocked(writeFileBuffer).mockImplementation(async (path, content) => {
      writtenFiles.set(path, content);
    });
    vi.mocked(readFileContent).mockImplementation(
      async (path: string) => writtenFiles.get(path)?.toString() ?? "",
    );
    // The in-memory files join the real ones, which the local rules live in.
    const actualFile = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
    vi.mocked(listFilePathsRecursively).mockImplementation(async (dirPath, options) => {
      const inMemory = [...writtenFiles.keys()]
        .filter((path) => path.startsWith(`${dirPath}${sep}`))
        .map((path) => relative(dirPath, path));
      const onDisk = await actualFile.listFilePathsRecursively(dirPath, options);
      return [...new Set([...onDisk, ...inMemory])].toSorted();
    });
    vi.mocked(removeDirectory).mockResolvedValue(undefined);
    vi.mocked(removeFile).mockResolvedValue(undefined);
    vi.mocked(writeFileContent).mockImplementation(async (path: string, content: string) => {
      writtenFiles.set(path, content);
    });
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
  });

  it("should return zero counts with empty sources", async () => {
    const result = await resolveAndFetchSources({ logger, sources: [], projectRoot: testDir });

    expect(result).toEqual({
      fetchedSkillCount: 0,
      fetchedRuleCount: 0,
      fetchedCommandCount: 0,
      fetchedSubagentCount: 0,
      sourcesProcessed: 0,
      failedSourceCount: 0,
    });
  });

  it("should skip fetching when skipSources is true", async () => {
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
      options: { skipSources: true },
    });

    expect(result).toEqual({
      fetchedSkillCount: 0,
      fetchedRuleCount: 0,
      fetchedCommandCount: 0,
      fetchedSubagentCount: 0,
      sourcesProcessed: 0,
      failedSourceCount: 0,
    });
    expect(mockClientInstance.getDefaultBranch).not.toHaveBeenCalled();
  });

  it("should reserve skill names from fully installed existing sources", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const existingIntegrity = seedCuratedSkill({
      curatedDir: join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH),
      name: "existing-skill",
    });
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/existing": {
          resolvedRef: "existing-sha",
          skills: { "existing-skill": { integrity: existingIntegrity } },
        },
      },
    });
    vi.mocked(directoryExists).mockResolvedValue(true);

    const result = await getInstalledSourceSkillNames({
      sources: [{ source: "org/existing" }],
      projectRoot: testDir,
      logger,
    });

    expect(result).toEqual(["existing-skill"]);
  });

  it("should reserve rule names from fully installed existing sources", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/existing": {
          resolvedRef: "existing-sha",
          skills: {},
          rules: {
            "testing-guidelines": {
              integrity: computeRuleIntegrity(""),
            },
          },
          ruleSelection: ["testing-guidelines"],
          rulesPath: "rules",
          resolvedRuleNames: ["testing-guidelines"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);

    const result = await getInstalledSourceFileNames({
      sources: [{ source: "org/existing", rules: ["testing-guidelines"] }],
      projectRoot: testDir,
      feature: "rules",
      logger,
    });

    expect(result).toEqual(["testing-guidelines"]);
  });

  it("should reject a rule source whose lock predates rule tracking", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/existing": {
          resolvedRef: "existing-sha",
          skills: {},
        },
      },
    });

    await expect(
      getInstalledSourceFileNames({
        sources: [{ source: "org/existing", rules: ["testing-guidelines"] }],
        projectRoot: testDir,
        feature: "rules",
        logger,
      }),
    ).rejects.toThrow(/Run 'rulesync install' before adding another source/);
  });

  it("should reject an existing source that is not locked and installed", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });

    await expect(
      getInstalledSourceSkillNames({
        sources: [{ source: "org/missing" }],
        projectRoot: testDir,
        logger,
      }),
    ).rejects.toThrow(/Run 'rulesync install' before adding another source/);
  });

  it("should reject an existing source whose skill selection widened past the lockfile", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/existing": {
          resolvedRef: "sha-123",
          skills: { "skill-a": { integrity: "sha256-a" } },
          skillSelection: ["skill-a"],
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });

    await expect(
      getInstalledSourceSkillNames({
        sources: [{ source: "org/existing", skills: ["skill-a", "skill-b"] }],
        projectRoot: testDir,
        logger,
      }),
    ).rejects.toThrow(/Run 'rulesync install' before adding another source/);
  });

  it("should preserve locked skill directories when no remote skills match", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);

    // Pre-existing lock with previously fetched skills
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha",
          skills: {
            "old-skill-a": { integrity: "sha256-aaa" },
            "old-skill-b": { integrity: "sha256-bbb" },
          },
        },
      },
    });

    // old-skill-a exists on disk, old-skill-b does not, so the resolver checks the remote.
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path === join(curatedDir, "old-skill-a")) return true;
      return false;
    });

    // No remote skills after cleanup
    mockClientInstance.listDirectory.mockResolvedValue([]);

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    // A source with no matching remote skills fails before mutating the previous install.
    expect(removeDirectory).not.toHaveBeenCalledWith(join(curatedDir, "old-skill-a"));
    expect(removeDirectory).not.toHaveBeenCalledWith(curatedDir);
  });

  it("should skip re-fetch when SHA matches lockfile and skills exist on disk", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);

    // Lock has a source with resolved SHA and skills
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: {
            "cached-skill": { integrity: seedCuratedSkill({ curatedDir, name: "cached-skill" }) },
          },
          skillSelection: ["*"],
          skillsPath: "skills",
        },
      },
    });

    // All locked skill dirs exist on disk
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path === join(curatedDir, "cached-skill")) return true;
      return false;
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    // Should not call listDirectory (no re-fetch)
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    // fetchedSkillCount is 0 because nothing was newly fetched
    expect(result.fetchedSkillCount).toBe(0);
    expect(result.sourcesProcessed).toBe(1);
    // removeDirectory should not have been called (no cleanup needed)
    expect(removeDirectory).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "a locked file was edited",
      tamper: (skillDir: string) =>
        writtenFiles.set(join(skillDir, "SKILL.md"), "# cached-skill\nedited\n"),
    },
    {
      name: "a file was added",
      tamper: (skillDir: string) => writtenFiles.set(join(skillDir, "notes.md"), "extra\n"),
    },
    {
      name: "a locked file was removed",
      tamper: (skillDir: string) => writtenFiles.delete(join(skillDir, "references/guide.md")),
    },
  ])("should re-fetch a locked skill in frozen mode when $name", async ({ tamper }) => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    const skillDir = join(curatedDir, "cached-skill");
    const remoteFiles = { "SKILL.md": "# cached-skill\n", "references/guide.md": "guide\n" };
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          skills: {
            "cached-skill": {
              integrity: seedCuratedSkill({ curatedDir, name: "cached-skill", files: remoteFiles }),
            },
          },
          skillSelection: ["*"],
          skillsPath: "skills",
        },
      },
    });
    tamper(skillDir);
    vi.mocked(directoryExists).mockImplementation(async (path: string) => path === skillDir);
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "cached-skill", path: "skills/cached-skill", type: "dir" }];
        }
        if (path === "skills/cached-skill") {
          return [
            { name: "SKILL.md", path: "skills/cached-skill/SKILL.md", type: "file", size: 20 },
            { name: "references", path: "skills/cached-skill/references", type: "dir" },
          ];
        }
        if (path === "skills/cached-skill/references") {
          return [
            {
              name: "guide.md",
              path: "skills/cached-skill/references/guide.md",
              type: "file",
              size: 10,
            },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_owner: string, _repo: string, path: string) =>
        path.endsWith("SKILL.md") ? remoteFiles["SKILL.md"] : remoteFiles["references/guide.md"],
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo" }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.failedSourceCount).toBe(0);
    expect(result.fetchedSkillCount).toBe(1);
    expect(removeDirectory).toHaveBeenCalledWith(skillDir);
    expect(writtenFiles.get(join(skillDir, "SKILL.md"))).toBe(remoteFiles["SKILL.md"]);
    expect(writtenFiles.get(join(skillDir, "references", "guide.md"))).toBe(
      remoteFiles["references/guide.md"],
    );
    expect(writeLockFile).not.toHaveBeenCalled();
  });

  it("should not count an existing source with an edited skill as fully installed", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/existing": {
          resolvedRef: "existing-sha",
          skills: {
            "existing-skill": {
              integrity: seedCuratedSkill({ curatedDir, name: "existing-skill" }),
            },
          },
        },
      },
    });
    writtenFiles.set(join(curatedDir, "existing-skill", "SKILL.md"), "edited\n");
    vi.mocked(directoryExists).mockResolvedValue(true);

    await expect(
      getInstalledSourceSkillNames({
        sources: [{ source: "org/existing" }],
        projectRoot: testDir,
        logger,
      }),
    ).rejects.toThrow('Existing source "org/existing" is not fully installed.');
  });

  /** Answer `directoryExists` from the in-memory files, as a real disk would. */
  function existsInMemory(): void {
    vi.mocked(directoryExists).mockImplementation(async (path: string) =>
      [...writtenFiles.keys()].some((filePath) => filePath.startsWith(`${path}${sep}`)),
    );
    vi.mocked(removeDirectory).mockImplementation(async (path: string) => {
      for (const filePath of writtenFiles.keys()) {
        if (filePath.startsWith(`${path}${sep}`)) {
          writtenFiles.delete(filePath);
        }
      }
    });
  }

  /** List one skill named `name` with the given files under `skills/` of every repository. */
  function mockRemoteSkill(params: {
    name: string;
    files: (owner: string) => Record<string, string>;
  }) {
    const { name, files } = params;
    mockClientInstance.listDirectory.mockImplementation(
      async (owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name, path: `skills/${name}`, type: "dir" }];
        }
        const prefix = `skills/${name}`;
        if (path !== prefix && !path.startsWith(`${prefix}/`)) {
          return [];
        }
        const inner = path === prefix ? "" : path.slice(prefix.length + 1);
        const entries = new Map<
          string,
          { name: string; path: string; type: string; size?: number }
        >();
        for (const relativePath of Object.keys(files(owner))) {
          if (inner !== "" && !relativePath.startsWith(`${inner}/`)) continue;
          const rest = inner === "" ? relativePath : relativePath.slice(inner.length + 1);
          const [head, ...tail] = rest.split("/");
          const entryPath = `${path}/${head}`;
          entries.set(
            head!,
            tail.length === 0
              ? { name: head!, path: entryPath, type: "file", size: 1 }
              : { name: head!, path: entryPath, type: "dir" },
          );
        }
        return [...entries.values()];
      },
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (owner: string, _repo: string, path: string) =>
        files(owner)[path.slice(`skills/${name}/`.length)],
    );
  }

  it("should reuse a skill it installed itself on the next frozen install", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const skillDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "demo");
    existsInMemory();
    mockRemoteSkill({
      name: "demo",
      files: () => ({ "SKILL.md": "# demo\n", "references/guide.md": "guide\n" }),
    });

    const first = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo" }],
      projectRoot: testDir,
    });
    expect(first.fetchedSkillCount).toBe(1);
    expect(writtenFiles.get(join(skillDir, "references", "guide.md"))).toBe("guide\n");

    const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock;
    vi.mocked(readLockFile).mockResolvedValue(writtenLock!);
    mockClientInstance.listDirectory.mockClear();
    mockClientInstance.getFileContent.mockClear();
    vi.mocked(writeFileContent).mockClear();

    const second = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo" }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(second.failedSourceCount).toBe(0);
    expect(second.fetchedSkillCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
    expect(writeFileContent).not.toHaveBeenCalled();
  });

  describe("several entries of the same repository", () => {
    const marketplace = "https://github.com/org/plugin-marketplace.git";

    /** Serve skills under each `<path>/<name>/SKILL.md` of the repository. */
    function mockMarketplace(skillsByPath: Record<string, string[]>) {
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          const names = skillsByPath[path];
          if (names) {
            return names.map((name) => ({ name, path: `${path}/${name}`, type: "dir" }));
          }
          for (const [basePath, skillNames] of Object.entries(skillsByPath)) {
            for (const name of skillNames) {
              if (path === `${basePath}/${name}`) {
                return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
              }
            }
          }
          return [];
        },
      );
      mockClientInstance.getFileContent.mockImplementation(
        async (_owner: string, _repo: string, path: string) => `# ${path}\n`,
      );
    }

    const teamA = { source: marketplace, ref: "main", path: "plugins/team-a/skills" };
    const teamB = { source: marketplace, ref: "main", path: "plugins/team-b/skills" };
    const keyA = "org/plugin-marketplace#path=plugins/team-a/skills&ref=main";
    const keyB = "org/plugin-marketplace#path=plugins/team-b/skills&ref=main";

    /** A lock entry for one team's skills, as an earlier install recorded it. */
    function lockedTeamEntry(params: { curatedDir: string; team: string; resolvedRef: string }) {
      const { curatedDir, team, resolvedRef } = params;
      const name = `skill-${team.at(-1)}1`;
      return {
        requestedRef: "main",
        resolvedRef,
        skills: { [name]: { integrity: seedCuratedSkill({ curatedDir, name }) } },
        skillSelection: [name],
        skillsPath: `plugins/${team}/skills`,
      };
    }

    it("should carry a bare-key entry over when a second entry for its repository is added", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      const lockedSha = "a".repeat(40);
      existsInMemory();
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          "org/plugin-marketplace": lockedTeamEntry({
            curatedDir,
            team: "team-a",
            resolvedRef: lockedSha,
          }),
        },
      });
      mockMarketplace({
        "plugins/team-a/skills": ["skill-a1"],
        "plugins/team-b/skills": ["skill-b1"],
      });
      mockClientInstance.resolveRefToSha.mockResolvedValue("b".repeat(40));
      const sources = [
        { ...teamA, skills: ["skill-a1"] },
        { ...teamB, skills: ["skill-b1"] },
      ];

      // The new entry is not locked yet, so a frozen install still fails...
      await expect(
        resolveAndFetchSources({
          logger,
          sources,
          projectRoot: testDir,
          options: { frozen: true },
        }),
      ).rejects.toThrow(`Frozen install failed`);

      // ...and a plain install keeps the existing entry at its locked commit.
      const result = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(1);
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
        "org",
        "plugin-marketplace",
        "plugins/team-a/skills",
        expect.anything(),
      );
      expect(removeDirectory).not.toHaveBeenCalledWith(join(curatedDir, "skill-a1"));
      const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)![0].lock;
      expect(Object.keys(writtenLock.sources).toSorted()).toEqual([keyA, keyB]);
      expect(writtenLock.sources[keyA]!.resolvedRef).toBe(lockedSha);
      expect(Object.keys(writtenLock.sources[keyA]!.skills)).toEqual(["skill-a1"]);
    });

    it("should carry the remaining entry over to the bare key when the other is removed", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      const lockedSha = "a".repeat(40);
      existsInMemory();
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [keyB]: lockedTeamEntry({ curatedDir, team: "team-b", resolvedRef: "c".repeat(40) }),
          [keyA]: lockedTeamEntry({ curatedDir, team: "team-a", resolvedRef: lockedSha }),
        },
      });
      mockClientInstance.resolveRefToSha.mockResolvedValue("b".repeat(40));
      const sources = [{ ...teamA, skills: ["skill-a1"] }];

      const frozen = await resolveAndFetchSources({
        logger,
        sources,
        projectRoot: testDir,
        options: { frozen: true },
      });
      expect(frozen.failedSourceCount).toBe(0);
      expect(frozen.fetchedSkillCount).toBe(0);
      expect(writeLockFile).not.toHaveBeenCalled();

      const plain = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
      expect(plain.failedSourceCount).toBe(0);
      expect(plain.fetchedSkillCount).toBe(0);
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
      expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
      expect(removeDirectory).toHaveBeenCalledWith(join(curatedDir, "skill-b1"));
      expect(removeDirectory).not.toHaveBeenCalledWith(join(curatedDir, "skill-a1"));
      const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)![0].lock;
      expect(Object.keys(writtenLock.sources)).toEqual(["org/plugin-marketplace"]);
      expect(writtenLock.sources["org/plugin-marketplace"]!.resolvedRef).toBe(lockedSha);
      expect(Object.keys(writtenLock.sources["org/plugin-marketplace"]!.skills)).toEqual([
        "skill-a1",
      ]);
    });

    it("should not let an earlier rules-only entry take over an entry that also locked skills", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      const lockedSha = "a".repeat(40);
      existsInMemory();
      // Team A was declared alone, taking skills and rules.
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          "org/plugin-marketplace": {
            ...lockedTeamEntry({ curatedDir, team: "team-a", resolvedRef: lockedSha }),
            rules: { "shared-rule": { integrity: "sha256-x" } },
            ruleSelection: ["shared-rule"],
            rulesPath: "rules",
            resolvedRuleNames: ["shared-rule"],
          },
        },
      });
      mockMarketplace({ "plugins/team-a/skills": ["skill-a1"] });
      const listSkills = mockClientInstance.listDirectory.getMockImplementation();
      mockClientInstance.listDirectory.mockImplementation(
        async (owner: string, repo: string, path: string) =>
          path === "rules"
            ? ["shared-rule", "other-rule"].map((name) => ({
                name: `${name}.md`,
                path: `rules/${name}.md`,
                type: "file",
                size: 10,
              }))
            : listSkills(owner, repo, path),
      );
      mockClientInstance.resolveRefToSha.mockResolvedValue("b".repeat(40));

      // A rules-only entry of the same repository is declared before it.
      const result = await resolveAndFetchSources({
        logger,
        sources: [
          { source: marketplace, ref: "main", rules: ["other-rule"] },
          { ...teamA, skills: ["skill-a1"], rules: ["shared-rule"] },
        ],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
        "org",
        "plugin-marketplace",
        "plugins/team-a/skills",
        expect.anything(),
      );
      expect(removeDirectory).not.toHaveBeenCalledWith(join(curatedDir, "skill-a1"));
      const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)![0].lock;
      expect(writtenLock.sources[keyA]).toMatchObject({
        resolvedRef: lockedSha,
        skills: { "skill-a1": expect.anything() },
      });
      expect(writtenLock.sources["org/plugin-marketplace#ref=main"]).toMatchObject({
        resolvedRef: "b".repeat(40),
        skills: {},
        rules: { "other-rule": expect.anything() },
      });
    });

    it("should not carry over an entry recorded for another location", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      existsInMemory();
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [keyB]: lockedTeamEntry({ curatedDir, team: "team-b", resolvedRef: "c".repeat(40) }),
        },
      });
      mockMarketplace({ "plugins/team-a/skills": ["skill-a1"] });
      const sources = [{ ...teamA, skills: ["skill-a1"] }];

      await expect(
        resolveAndFetchSources({
          logger,
          sources,
          projectRoot: testDir,
          options: { frozen: true },
        }),
      ).rejects.toThrow("Frozen install failed");

      const result = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
      expect(result.fetchedSkillCount).toBe(1);
      const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)![0].lock;
      expect(Object.keys(writtenLock.sources)).toEqual(["org/plugin-marketplace"]);
      expect(writtenLock.sources["org/plugin-marketplace"]!.skillsPath).toBe(
        "plugins/team-a/skills",
      );
    });

    it("should keep every entry's skills across repeated installs without re-fetching", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      existsInMemory();
      mockMarketplace({
        "plugins/team-a/skills": ["skill-a1", "skill-a2"],
        "plugins/team-b/skills": ["skill-b1"],
      });
      const sources = [
        { ...teamA, skills: ["skill-a1", "skill-a2"] },
        { ...teamB, skills: ["skill-b1"] },
      ];

      const first = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
      expect(first.failedSourceCount).toBe(0);
      expect(first.fetchedSkillCount).toBe(3);
      const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock;
      expect(Object.keys(writtenLock!.sources).toSorted()).toEqual([keyA, keyB]);
      expect(Object.keys(writtenLock!.sources[keyA]!.skills)).toEqual(["skill-a1", "skill-a2"]);
      expect(writtenLock!.sources[keyA]!.skillsPath).toBe("plugins/team-a/skills");
      expect(Object.keys(writtenLock!.sources[keyB]!.skills)).toEqual(["skill-b1"]);
      expect(writtenLock!.sources[keyB]!.skillsPath).toBe("plugins/team-b/skills");

      // A plain install reuses both entries: nothing is fetched, removed or rewritten.
      vi.mocked(readLockFile).mockResolvedValue(writtenLock!);
      vi.mocked(writeLockFile).mockClear();
      mockClientInstance.listDirectory.mockClear();
      vi.mocked(removeDirectory).mockClear();
      const second = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
      expect(second.failedSourceCount).toBe(0);
      expect(second.fetchedSkillCount).toBe(0);
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
      expect(removeDirectory).not.toHaveBeenCalled();
      expect(writeLockFile).not.toHaveBeenCalled();

      // A frozen install passes against the same lockfile.
      const third = await resolveAndFetchSources({
        logger,
        sources,
        projectRoot: testDir,
        options: { frozen: true },
      });
      expect(third.failedSourceCount).toBe(0);
      expect(third.fetchedSkillCount).toBe(0);
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
      for (const name of ["skill-a1", "skill-a2", "skill-b1"]) {
        expect(writtenFiles.has(join(curatedDir, name, "SKILL.md"))).toBe(true);
      }
    });

    it("should only clean up the skills an entry itself installed", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      existsInMemory();
      mockMarketplace({
        "plugins/team-a/skills": ["skill-a1"],
        "plugins/team-b/skills": ["skill-b1", "skill-b2"],
      });
      const first = await resolveAndFetchSources({
        logger,
        sources: [
          { ...teamA, skills: ["skill-a1"] },
          { ...teamB, skills: ["skill-b1"] },
        ],
        projectRoot: testDir,
      });
      expect(first.fetchedSkillCount).toBe(2);
      vi.mocked(readLockFile).mockResolvedValue(
        vi.mocked(writeLockFile).mock.calls.at(-1)![0].lock,
      );
      vi.mocked(removeDirectory).mockClear();

      // Team B switches its selection: only its own previous skill is removed.
      const second = await resolveAndFetchSources({
        logger,
        sources: [
          { ...teamA, skills: ["skill-a1"] },
          { ...teamB, skills: ["skill-b2"] },
        ],
        projectRoot: testDir,
      });
      expect(second.failedSourceCount).toBe(0);
      expect(removeDirectory).toHaveBeenCalledWith(join(curatedDir, "skill-b1"));
      expect(removeDirectory).not.toHaveBeenCalledWith(join(curatedDir, "skill-a1"));
      expect(writtenFiles.has(join(curatedDir, "skill-a1", "SKILL.md"))).toBe(true);
      expect(writtenFiles.has(join(curatedDir, "skill-b1", "SKILL.md"))).toBe(false);
      expect(writtenFiles.has(join(curatedDir, "skill-b2", "SKILL.md"))).toBe(true);
      const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)![0].lock;
      expect(Object.keys(writtenLock.sources[keyA]!.skills)).toEqual(["skill-a1"]);
      expect(Object.keys(writtenLock.sources[keyB]!.skills)).toEqual(["skill-b2"]);
    });

    it("should still skip a skill name an earlier entry of the same repository took", async () => {
      const { writeLockFile } = await import("./sources-lock.js");
      existsInMemory();
      mockMarketplace({
        "plugins/team-a/skills": ["shared"],
        "plugins/team-b/skills": ["shared", "skill-b1"],
      });

      const result = await resolveAndFetchSources({
        logger,
        sources: [teamA, teamB],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Skipping duplicate skill "shared" from ${marketplace}`),
      );
      const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)![0].lock;
      expect(Object.keys(writtenLock.sources[keyA]!.skills)).toEqual(["shared"]);
      expect(Object.keys(writtenLock.sources[keyB]!.skills)).toEqual(["skill-b1"]);
    });

    it("should keep using a bare-key lockfile entry for a repository declared once", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      existsInMemory();
      // A lockfile written before entries were qualified by their path.
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          "org/plugin-marketplace": {
            requestedRef: "main",
            resolvedRef: "abc123def456",
            skills: {
              "skill-a1": { integrity: seedCuratedSkill({ curatedDir, name: "skill-a1" }) },
            },
            skillSelection: ["skill-a1"],
            skillsPath: "plugins/team-a/skills",
          },
        },
      });
      const sources = [{ ...teamA, skills: ["skill-a1"] }];

      const frozen = await resolveAndFetchSources({
        logger,
        sources,
        projectRoot: testDir,
        options: { frozen: true },
      });
      expect(frozen.failedSourceCount).toBe(0);
      expect(frozen.fetchedSkillCount).toBe(0);

      const plain = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
      expect(plain.failedSourceCount).toBe(0);
      expect(plain.fetchedSkillCount).toBe(0);
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
      expect(writeLockFile).not.toHaveBeenCalled();
    });

    it("should fail a frozen install when only one entry of the repository is locked", async () => {
      const { readLockFile } = await import("./sources-lock.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [keyA]: {
            requestedRef: "main",
            resolvedRef: "abc123def456",
            skills: {
              "skill-a1": { integrity: seedCuratedSkill({ curatedDir, name: "skill-a1" }) },
            },
            skillSelection: ["skill-a1"],
            skillsPath: "plugins/team-a/skills",
          },
        },
      });

      await expect(
        resolveAndFetchSources({
          logger,
          sources: [
            { ...teamA, skills: ["skill-a1"] },
            { ...teamB, skills: ["skill-b1"] },
          ],
          projectRoot: testDir,
          options: { frozen: true },
        }),
      ).rejects.toThrow("Frozen install failed");
    });

    it("should report each entry as installed through its own lock entry", async () => {
      const { writeLockFile, readLockFile } = await import("./sources-lock.js");
      existsInMemory();
      mockMarketplace({
        "plugins/team-a/skills": ["skill-a1"],
        "plugins/team-b/skills": ["skill-b1"],
      });
      const sources = [
        { ...teamA, skills: ["skill-a1"] },
        { ...teamB, skills: ["skill-b1"] },
      ];
      await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
      vi.mocked(readLockFile).mockResolvedValue(
        vi.mocked(writeLockFile).mock.calls.at(-1)![0].lock,
      );

      await expect(
        getInstalledSourceSkillNames({ sources, projectRoot: testDir, logger }),
      ).resolves.toEqual(["skill-a1", "skill-b1"]);
    });
  });

  it("should keep an earlier source's copy of a skill a later locked source also provides", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    const skillDir = join(curatedDir, "shared");
    const contentOf = (owner: string) => ({ "SKILL.md": `# shared from ${owner}\n` });
    // Source "org-b/repo" was installed alone and locked the skill...
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org-b/repo": {
          resolvedRef: "abc123def456",
          skills: {
            shared: {
              integrity: seedCuratedSkill({
                curatedDir,
                name: "shared",
                files: contentOf("org-b"),
              }),
            },
          },
          skillSelection: ["*"],
          skillsPath: "skills",
        },
      },
    });
    existsInMemory();
    mockRemoteSkill({ name: "shared", files: contentOf });
    // ...then "org-a/repo", declared first, starts providing the same name.
    const sources = [{ source: "org-a/repo" }, { source: "org-b/repo" }];

    const first = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
    expect(first.failedSourceCount).toBe(0);
    expect(writtenFiles.get(join(skillDir, "SKILL.md"))).toBe("# shared from org-a\n");
    // The later source's entry is reused: its locked copy was replaced by the earlier source's.
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
      "org-b",
      "repo",
      expect.anything(),
      expect.anything(),
    );

    // The next install, frozen, keeps that copy too and reuses both entries.
    const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock;
    vi.mocked(readLockFile).mockResolvedValue(writtenLock!);
    mockClientInstance.listDirectory.mockClear();
    const second = await resolveAndFetchSources({
      logger,
      sources,
      projectRoot: testDir,
      options: { frozen: true },
    });
    expect(second.failedSourceCount).toBe(0);
    expect(second.fetchedSkillCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(writtenFiles.get(join(skillDir, "SKILL.md"))).toBe("# shared from org-a\n");

    expect(removeDirectory).not.toHaveBeenCalledWith(skillDir);
    await expect(
      getInstalledSourceSkillNames({ sources, projectRoot: testDir, logger }),
    ).resolves.toEqual(["shared"]);
  });

  it("should reject a tampered skill shared by several installed sources", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    const skillDir = join(curatedDir, "shared");
    // The earlier source's copy is on disk; the later source locked its own
    // content, which is only checked for presence.
    const earlierIntegrity = seedCuratedSkill({
      curatedDir,
      name: "shared",
      files: { "SKILL.md": "# shared from org-a\n" },
    });
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org-a/repo": {
          resolvedRef: "sha-a",
          skills: { shared: { integrity: earlierIntegrity } },
        },
        "org-b/repo": {
          resolvedRef: "sha-b",
          skills: {
            shared: {
              integrity: computeSkillIntegrity([
                { path: "SKILL.md", content: "# shared from org-b\n" },
              ]),
            },
          },
        },
      },
    });
    existsInMemory();
    const sources = [{ source: "org-a/repo" }, { source: "org-b/repo" }];

    await expect(
      getInstalledSourceSkillNames({ sources, projectRoot: testDir, logger }),
    ).resolves.toEqual(["shared"]);

    writtenFiles.set(join(skillDir, "SKILL.md"), "# shared from org-a\nedited\n");

    await expect(
      getInstalledSourceSkillNames({ sources, projectRoot: testDir, logger }),
    ).rejects.toThrow(/Existing source "org-a\/repo" is not fully installed/);
  });

  it("should only check the presence of a skill locked with an empty integrity", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    seedCuratedSkill({ curatedDir, name: "legacy-skill" });
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "legacy-skill": { integrity: "" } },
        },
      },
    });
    existsInMemory();

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", skills: ["legacy-skill"] }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.failedSourceCount).toBe(0);
    expect(result.fetchedSkillCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    await expect(
      getInstalledSourceSkillNames({
        sources: [{ source: "org/repo", skills: ["legacy-skill"] }],
        projectRoot: testDir,
        logger,
      }),
    ).resolves.toEqual(["legacy-skill"]);
  });

  it("should fetch skills from a remote source", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [
            { name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 },
            {
              name: "logo.png",
              path: "skills/my-skill/logo.png",
              type: "file",
              size: bytes.length,
            },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileBuffer = vi.fn(async (_owner: string, _repo: string, path: string) =>
      path.endsWith("logo.png") ? bytes : Buffer.from("# My Skill\nContent here."),
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
    expect(result.fetchedSkillCount).toBe(1);
    expect(result.sourcesProcessed).toBe(1);

    const expectedFilePath = join(
      testDir,
      RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
      "my-skill",
      "SKILL.md",
    );
    expect(writeFileBuffer).toHaveBeenCalledWith(
      expectedFilePath,
      Buffer.from("# My Skill\nContent here."),
    );
    expect(
      writtenFiles.get(
        join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "my-skill", "logo.png"),
      ),
    ).toEqual(bytes);
  });

  it("should keep the executable bit git records for a GitHub skill's scripts", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [
            { name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 },
            { name: "run.sh", path: "skills/my-skill/run.sh", type: "file", size: 10 },
            { name: "notes.md", path: "skills/my-skill/notes.md", type: "file", size: 10 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.listExecutablePaths.mockResolvedValue({
      paths: new Set(["skills/my-skill/run.sh"]),
      symlinkPaths: new Set(),
      truncated: false,
    });

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    const skillDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "my-skill");
    // The tree is read at the same ref the contents come from.
    const contentRef = mockClientInstance.getFileContent.mock.calls[0]?.[3];
    expect(mockClientInstance.listExecutablePaths).toHaveBeenCalledTimes(1);
    expect(mockClientInstance.listExecutablePaths).toHaveBeenCalledWith("org", "repo", contentRef);
    expect(applyFileMode).toHaveBeenCalledTimes(1);
    expect(applyFileMode).toHaveBeenCalledWith(join(skillDir, "run.sh"), 0o755);
  });

  it("should not list file modes for a GitHub skill made only of SKILL.md", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [{ name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 }];
        }
        return [];
      },
    );

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    expect(mockClientInstance.listExecutablePaths).not.toHaveBeenCalled();
    expect(applyFileMode).not.toHaveBeenCalled();
  });

  it("should still install a GitHub skill when its file modes cannot be read", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [
            { name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 },
            { name: "run.sh", path: "skills/my-skill/run.sh", type: "file", size: 10 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.listExecutablePaths.mockRejectedValue(new Error("tree unavailable"));

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(applyFileMode).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not read file modes from org/repo"),
    );
  });

  it("should list file modes once for a GitHub source with several skills", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "skill-a", path: "skills/skill-a", type: "dir" },
            { name: "skill-b", path: "skills/skill-b", type: "dir" },
          ];
        }
        if (path === "skills/skill-a" || path === "skills/skill-b") {
          return [
            { name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 100 },
            { name: "run.sh", path: `${path}/run.sh`, type: "file", size: 10 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.listExecutablePaths.mockResolvedValue({
      paths: new Set(["skills/skill-a/run.sh", "skills/skill-b/run.sh"]),
      symlinkPaths: new Set(),
      truncated: false,
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    expect(result.fetchedSkillCount).toBe(2);
    expect(mockClientInstance.listExecutablePaths).toHaveBeenCalledTimes(1);
    expect(applyFileMode).toHaveBeenCalledWith(join(curatedDir, "skill-a", "run.sh"), 0o755);
    expect(applyFileMode).toHaveBeenCalledWith(join(curatedDir, "skill-b", "run.sh"), 0o755);
  });

  it("should keep the executable bit of a root-level GitHub skill's scripts", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "SKILL.md", path: "skills/SKILL.md", type: "file", size: 100 },
            { name: "run.sh", path: "skills/run.sh", type: "file", size: 10 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.listExecutablePaths.mockResolvedValue({
      paths: new Set(["skills/run.sh"]),
      symlinkPaths: new Set(),
      truncated: false,
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", skills: ["my-skill"] }],
      projectRoot: testDir,
    });

    const skillDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "my-skill");
    expect(result.fetchedSkillCount).toBe(1);
    expect(mockClientInstance.listExecutablePaths).toHaveBeenCalledTimes(1);
    expect(applyFileMode).toHaveBeenCalledTimes(1);
    expect(applyFileMode).toHaveBeenCalledWith(join(skillDir, "run.sh"), 0o755);
  });

  it("should warn when the GitHub tree listing behind the executable bits is truncated", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [
            { name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 },
            { name: "run.sh", path: "skills/my-skill/run.sh", type: "file", size: 10 },
            { name: "other.sh", path: "skills/my-skill/other.sh", type: "file", size: 10 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.listExecutablePaths.mockResolvedValue({
      paths: new Set(["skills/my-skill/run.sh"]),
      symlinkPaths: new Set(),
      truncated: true,
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    const skillDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "my-skill");
    expect(result.fetchedSkillCount).toBe(1);
    expect(applyFileMode).toHaveBeenCalledTimes(1);
    expect(applyFileMode).toHaveBeenCalledWith(join(skillDir, "run.sh"), 0o755);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("cut short by the API"));
  });

  it("should keep the executable bit of a git-transport skill's scripts", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "my-skill/SKILL.md", content: "# My Skill", size: 10, executable: false },
      { relativePath: "my-skill/scripts/run.sh", content: "#!/bin/sh", size: 9, executable: true },
    ]);

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://example.com/team/skills.git", transport: "git" }],
      projectRoot: testDir,
    });

    const skillDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "my-skill");
    expect(applyFileMode).toHaveBeenCalledTimes(1);
    expect(applyFileMode).toHaveBeenCalledWith(join(skillDir, "scripts", "run.sh"), 0o755);
  });

  it("should fetch only selected rules from a GitHub source", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "exports/rules") {
          return [
            {
              name: "typescript-conventions.md",
              path: "exports/rules/typescript-conventions.md",
              type: "file",
              size: 1,
            },
            {
              name: "testing-guidelines.md",
              path: "exports/rules/testing-guidelines.md",
              type: "file",
              size: 1,
            },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("---\ntargets: ['*']\n---\nUse Vitest.");

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://github.com/org/repo",
          rules: ["testing-guidelines"],
          rulesPath: "exports/rules",
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(result.fetchedRuleCount).toBe(1);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
      "org",
      "repo",
      "skills",
      expect.any(String),
    );
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "testing-guidelines.md"),
      "---\ntargets: ['*']\n---\nUse Vitest.",
    );
    const { writeLockFile } = await import("./sources-lock.js");
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      ruleSelection: ["testing-guidelines"],
      rulesPath: "exports/rules",
      resolvedRuleNames: ["testing-guidelines"],
    });
  });

  it("should reuse one resolved SHA for skills and rules from the same source", async () => {
    const { writeLockFile } = await import("./sources-lock.js");
    const firstSha = "a".repeat(40);
    const secondSha = "b".repeat(40);
    mockClientInstance.resolveRefToSha
      .mockResolvedValueOnce(firstSha)
      .mockResolvedValueOnce(secondSha);
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "shared", path: "skills/shared", type: "dir" }];
        }
        if (path === "skills/shared") {
          return [{ name: "SKILL.md", path: "skills/shared/SKILL.md", type: "file", size: 50 }];
        }
        if (path === "rules") {
          return [{ name: "shared.md", path: "rules/shared.md", type: "file", size: 1 }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", skills: ["shared"], rules: ["shared"] }],
      projectRoot: testDir,
      options: { updateSources: true },
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(result.fetchedRuleCount).toBe(1);
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]?.resolvedRef,
    ).toBe(firstSha);
  });

  it("should point to omitting `skills` when a source sets an empty skills list", async () => {
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["shared"], skills: [] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(result.fetchedRuleCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to fetch source "org/repo": Error: `skills` is an empty list for org/repo. To take no skills from this source, omit `skills` and list only `rules`.',
    );
  });

  it("should point to omitting `rules` when a source sets an empty rules list", async () => {
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", skills: ["shared"], rules: [] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(result.fetchedSkillCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to fetch source "org/repo": Error: `rules` is an empty list for org/repo. To take no rules from this source, omit `rules` and list the skills you want in `skills`.',
    );
  });

  it("should keep `skills` in the hint when a source sets an empty rules list without skills", async () => {
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: [] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(result.fetchedSkillCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to fetch source "org/repo": Error: `rules` is an empty list for org/repo. To take no rules from this source, omit `rules` and list the skills you want in `skills`.',
    );
  });

  it("should suggest removing the source when both skills and rules are empty lists", async () => {
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", skills: [], rules: [] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to fetch source "org/repo": Error: `skills` and `rules` are both empty lists for org/repo. To take nothing from this source, remove it from `sources`.',
    );
  });

  it("should reject an empty skills list for a git source before fetching", async () => {
    const { fetchSkillFiles, resolveDefaultRef } = await import("./git-client.js");
    const result = await resolveAndFetchSources({
      logger,
      sources: [
        { source: "https://example.com/org/repo.git", transport: "git", rules: ["*"], skills: [] },
      ],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(resolveDefaultRef).not.toHaveBeenCalled();
    expect(fetchSkillFiles).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("`skills` is an empty list for https://example.com/org/repo.git."),
    );
  });

  it("should reject an empty skills list for an npm source before fetching", async () => {
    const { fetchPackument } = await import("./npm-client.js");
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "example", transport: "npm", skills: [] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(fetchPackument).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("`skills` is an empty list for example."),
    );
  });

  it("should reject prototype-polluting rule names", async () => {
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "__proto__.md", path: "rules/__proto__.md", type: "file", size: 1 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(result.fetchedRuleCount).toBe(0);
    expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
    expect(writeFileContent).not.toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "__proto__.md"),
      expect.any(String),
    );
  });

  it("should refetch cached rules when updating a combined source", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const oldRuleContent = "old rule";
    const newRuleContent = "new rule";
    const newSha = "a".repeat(40);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          requestedRef: "main",
          resolvedRef: "b".repeat(40),
          skills: { shared: { integrity: "sha256-old-skill" } },
          rules: { shared: { integrity: computeRuleIntegrity(oldRuleContent) } },
          ruleSelection: ["shared"],
          rulesPath: "rules",
          resolvedRuleNames: ["shared"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    vi.mocked(readFileContent).mockResolvedValue(oldRuleContent);
    mockClientInstance.resolveRefToSha.mockResolvedValue(newSha);
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "shared", path: "skills/shared", type: "dir" }];
        }
        if (path === "skills/shared") {
          return [{ name: "SKILL.md", path: "skills/shared/SKILL.md", type: "file", size: 50 }];
        }
        if (path === "rules") {
          return [{ name: "shared.md", path: "rules/shared.md", type: "file", size: 1 }];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_owner: string, _repo: string, path: string) =>
        path === "rules/shared.md" ? newRuleContent : "new skill",
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", skills: ["shared"], rules: ["shared"] }],
      projectRoot: testDir,
      options: { updateSources: true },
    });

    expect(result.fetchedRuleCount).toBe(1);
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledTimes(1);
    expect(mockClientInstance.getFileContent).toHaveBeenCalledWith(
      "org",
      "repo",
      "rules/shared.md",
      newSha,
    );
    expect(
      vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]?.rules?.shared
        ?.integrity,
    ).toBe(computeRuleIntegrity(newRuleContent));
  });

  it.each([
    { frozen: true, expectedFailures: 1 },
    { frozen: false, expectedFailures: 0 },
  ])(
    "should handle a rule integrity mismatch at the locked ref (frozen: $frozen)",
    async ({ frozen, expectedFailures }) => {
      const { readLockFile } = await import("./sources-lock.js");
      const lockedSha = "c".repeat(40);
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          "org/repo": {
            requestedRef: "main",
            resolvedRef: lockedSha,
            skills: {},
            rules: { shared: { integrity: computeRuleIntegrity("locked rule") } },
            ruleSelection: ["shared"],
            rulesPath: "rules",
            resolvedRuleNames: ["shared"],
          },
        },
      });
      vi.mocked(fileExists).mockResolvedValue(false);
      mockClientInstance.resolveRefToSha.mockResolvedValue(lockedSha);
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) =>
          path === "rules"
            ? [{ name: "shared.md", path: "rules/shared.md", type: "file", size: 1 }]
            : [],
      );
      mockClientInstance.getFileContent.mockResolvedValue("tampered rule");

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: "org/repo", rules: ["shared"] }],
        projectRoot: testDir,
        options: { frozen },
      });

      expect(result.failedSourceCount).toBe(expectedFailures);
      const wroteTampered = vi
        .mocked(writeFileContent)
        .mock.calls.some(
          ([path, content]) => path.endsWith("shared.md") && content === "tampered rule",
        );
      expect(wroteTampered).toBe(!frozen);
      if (frozen) {
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining("Refusing to install it under --frozen"),
        );
      } else {
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Integrity mismatch"));
      }
    },
  );

  it("should preserve existing rules when a GitHub download fails", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "old-sha",
          skills: {},
          rules: { old: { integrity: computeRuleIntegrity("old content") } },
          ruleSelection: ["*"],
          rulesPath: "rules",
          resolvedRuleNames: ["old"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    vi.mocked(readFileContent).mockResolvedValue("old content");
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "new.md", path: "rules/new.md", type: "file", size: 1 },
    ]);
    mockClientInstance.getFileContent.mockRejectedValue(new Error("download failed"));

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["*"] }],
      projectRoot: testDir,
      options: { updateSources: true },
    });

    expect(result.failedSourceCount).toBe(1);
    expect(removeFile).not.toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "old.md"),
    );
  });

  it("should restore existing rules when writing a replacement fails", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const oldRulePath = join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "old.md");
    const newRulePath = join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "new.md");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "old-sha",
          skills: {},
          rules: { old: { integrity: computeRuleIntegrity("old content") } },
          ruleSelection: ["*"],
          rulesPath: "rules",
          resolvedRuleNames: ["old"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    vi.mocked(readFileContent).mockResolvedValue("old content");
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "new.md", path: "rules/new.md", type: "file", size: 1 },
    ]);
    mockClientInstance.getFileContent.mockResolvedValue("new content");
    vi.mocked(writeFileContent).mockImplementation(async (path) => {
      if (path === newRulePath) {
        throw new Error("write failed");
      }
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["*"] }],
      projectRoot: testDir,
      options: { updateSources: true },
    });

    expect(result.failedSourceCount).toBe(1);
    expect(removeFile).toHaveBeenCalledWith(newRulePath);
    expect(writeFileContent).toHaveBeenCalledWith(oldRulePath, "old content");
  });

  it("should let a local rule override a curated rule with the same name", async () => {
    await writeLocalRule({ projectRoot: testDir, name: "testing-guidelines" });
    mockClientInstance.listDirectory.mockResolvedValue([
      {
        name: "testing-guidelines.md",
        path: "rules/testing-guidelines.md",
        type: "file",
        size: 1,
      },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", rules: ["testing-guidelines"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(0);
    expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining("local rule takes precedence"),
    );
  });

  it("should not read an already-fetched curated rule as a local rule", async () => {
    // The curated subtree holds the fetched copies of the remote rules. Reading
    // one of them as a rule the project holds itself would make it take
    // precedence over its own source and never be refreshed again.
    const curatedDir = join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH);
    await mkdir(curatedDir, { recursive: true });
    await writeFile(join(curatedDir, "testing-guidelines.md"), "# fetched\n", "utf8");
    mockClientInstance.listDirectory.mockResolvedValue([
      {
        name: "testing-guidelines.md",
        path: "rules/testing-guidelines.md",
        type: "file",
        size: 1,
      },
    ]);
    mockClientInstance.getFileContent.mockResolvedValue("remote content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", rules: ["testing-guidelines"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(1);
  });

  it("should not let a file with an upper-case extension shadow a remote rule", async () => {
    // The glob that loads the rules matches `*.md` case-sensitively, so a
    // `NOTES.MD` is not a rule. Counting it here would skip the remote rule of
    // that name and leave the project with neither.
    const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
    await mkdir(rulesDir, { recursive: true });
    await writeFile(join(rulesDir, "testing-guidelines.MD"), "# not a rule\n", "utf8");
    mockClientInstance.listDirectory.mockResolvedValue([
      {
        name: "testing-guidelines.md",
        path: "rules/testing-guidelines.md",
        type: "file",
        size: 1,
      },
    ]);
    mockClientInstance.getFileContent.mockResolvedValue("remote content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", rules: ["testing-guidelines"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(1);
  });

  it.skipIf(process.platform === "win32")(
    "should not let a symbolic link to another rule shadow a remote rule",
    async () => {
      // The walk reports every name it passes, while the glob that loads the
      // rules keeps one name per file. A rule shared inside the tree through a
      // link loads only under the name the glob keeps, so counting the alias
      // here would skip the remote rule and leave the project with neither.
      const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
      await mkdir(join(rulesDir, "shared"), { recursive: true });
      await writeFile(join(rulesDir, "shared", "base.md"), "# shared\n", "utf8");
      await symlink(join(rulesDir, "shared", "base.md"), join(rulesDir, "testing-guidelines.md"));
      mockClientInstance.listDirectory.mockResolvedValue([
        {
          name: "testing-guidelines.md",
          path: "rules/testing-guidelines.md",
          type: "file",
          size: 1,
        },
      ]);
      mockClientInstance.getFileContent.mockResolvedValue("remote content");

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: "https://github.com/org/repo", rules: ["testing-guidelines"] }],
        projectRoot: testDir,
      });

      expect(result.fetchedRuleCount).toBe(1);
    },
  );

  it("should remove a formerly owned curated rule even when a local rule has the same name", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedRulePath = join(
      testDir,
      RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH,
      "testing-guidelines.md",
    );
    const curatedSkillDir = join(
      testDir,
      RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
      "cached-skill",
    );
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha",
          skills: {
            "cached-skill": {
              integrity: seedCuratedSkill({
                curatedDir: join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH),
                name: "cached-skill",
              }),
            },
          },
          skillSelection: ["*"],
          skillsPath: "skills",
          rules: { "testing-guidelines": { integrity: "sha256-old" } },
          ruleSelection: ["testing-guidelines"],
          rulesPath: "rules",
          resolvedRuleNames: ["testing-guidelines"],
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path) => path === curatedSkillDir);
    vi.mocked(fileExists).mockImplementation(async (path) => path === curatedRulePath);
    await writeLocalRule({ projectRoot: testDir, name: "testing-guidelines" });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo" }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(0);
    expect(removeFile).toHaveBeenCalledWith(curatedRulePath);
  });

  it("should retain rule ownership when curated cleanup fails", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedRulePath = join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "old.md");
    const curatedSkillDir = join(
      testDir,
      RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
      "cached-skill",
    );
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha",
          skills: { "cached-skill": { integrity: "sha256-cached" } },
          rules: { old: { integrity: "sha256-old" } },
          ruleSelection: ["old"],
          rulesPath: "rules",
          resolvedRuleNames: ["old"],
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path) => path === curatedSkillDir);
    vi.mocked(fileExists).mockImplementation(async (path) => path === curatedRulePath);
    vi.mocked(removeFile).mockRejectedValue(new Error("delete failed"));

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo" }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(writeLockFile).not.toHaveBeenCalled();
  });

  it("should let the first declared source win for duplicate rules", async () => {
    mockClientInstance.listDirectory.mockResolvedValue([
      {
        name: "shared.md",
        path: "rules/shared.md",
        type: "file",
        size: 1,
      },
    ]);
    mockClientInstance.getFileContent.mockImplementation(
      async (owner: string) => `---\ntargets: ['*']\n---\nFrom ${owner}`,
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        { source: "first/repo", rules: ["shared"] },
        { source: "second/repo", rules: ["shared"] },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledTimes(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "shared.md"),
      "---\ntargets: ['*']\n---\nFrom first",
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("already fetched from another source"),
    );
  });

  it("should not remove a duplicate rule already written by an earlier source", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "second/repo": {
          resolvedRef: "abc123def456",
          skills: {},
          rules: { shared: { integrity: "sha256-old" } },
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "shared.md", path: "rules/shared.md", type: "file", size: 1 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        { source: "first/repo", rules: ["shared"] },
        { source: "second/repo", rules: ["shared"] },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(1);
    expect(removeFile).not.toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "shared.md"),
    );
  });

  it("should fetch selected rules through the git transport", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      {
        relativePath: "testing-guidelines.md",
        content: "---\ntargets: ['*']\n---\nUse Vitest.",
        size: 50,
      },
      {
        relativePath: "typescript-conventions.md",
        content: "---\ntargets: ['*']\n---\nUse TypeScript.",
        size: 60,
      },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://example.com/team/rules.git",
          transport: "git",
          rules: ["testing-guidelines"],
          rulesPath: "exports/rules",
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(1);
    expect(fetchSkillFiles).toHaveBeenCalledWith({
      url: "https://example.com/team/rules.git",
      ref: "main",
      resolvedRef: "a".repeat(40),
      skillsPath: "exports/rules",
      logger,
    });
  });

  it("should refetch cached git rules from the same SHA when updating a combined source", async () => {
    const { fetchSkillFiles, resolveRefTarget, resolveRefToSha } = await import("./git-client.js");
    const { readLockFile } = await import("./sources-lock.js");
    const source = "https://example.com/team/assets.git";
    const newSha = "a".repeat(40);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        [source]: {
          requestedRef: "main",
          resolvedRef: "b".repeat(40),
          skills: { shared: { integrity: "sha256-old-skill" } },
          rules: { shared: { integrity: computeRuleIntegrity("old rule") } },
          ruleSelection: ["shared"],
          rulesPath: "rules",
          resolvedRuleNames: ["shared"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    vi.mocked(readFileContent).mockResolvedValue("old rule");
    vi.mocked(resolveRefToSha).mockResolvedValue(newSha);
    vi.mocked(fetchSkillFiles)
      .mockResolvedValueOnce([{ relativePath: "shared/SKILL.md", content: "new skill", size: 50 }])
      .mockResolvedValueOnce([{ relativePath: "shared.md", content: "new rule", size: 50 }]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source, transport: "git", ref: "main", skills: ["shared"], rules: ["shared"] }],
      projectRoot: testDir,
      options: { updateSources: true },
    });

    expect(result.fetchedRuleCount).toBe(1);
    expect(resolveRefToSha).toHaveBeenCalledTimes(1);
    // The rules are fetched at the commit the skills resolved in this run,
    // which needs no second check.
    expect(resolveRefTarget).not.toHaveBeenCalled();
    expect(fetchSkillFiles).toHaveBeenCalledTimes(2);
    expect(fetchSkillFiles).toHaveBeenLastCalledWith({
      url: source,
      ref: "main",
      resolvedRef: newSha,
      skillsPath: "rules",
      logger,
    });
  });

  it("should fetch selected rules through the npm transport", async () => {
    const {
      fetchPackument,
      fetchTarball,
      getPackumentVersionDist,
      resolveNpmToken,
      resolvePackumentVersion,
    } = await import("./npm-client.js");
    const { extractPackageTarball } = await import("./npm-tar.js");
    vi.mocked(resolveNpmToken).mockReturnValue(undefined);
    vi.mocked(fetchPackument).mockResolvedValue({});
    vi.mocked(resolvePackumentVersion).mockReturnValue("1.0.0");
    vi.mocked(getPackumentVersionDist).mockReturnValue({
      tarball: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
      integrity: "sha512-example",
    });
    vi.mocked(fetchTarball).mockResolvedValue(Buffer.from("tarball"));
    vi.mocked(extractPackageTarball).mockReturnValue([
      {
        relativePath: "exports/rules/testing-guidelines.md",
        content: Buffer.from("---\ntargets: ['*']\n---\nUse Vitest."),
      },
      {
        relativePath: "exports/rules/typescript-conventions.md",
        content: Buffer.from("---\ntargets: ['*']\n---\nUse TypeScript."),
      },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "example",
          transport: "npm",
          rules: ["testing-guidelines"],
          rulesPath: "exports/rules",
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(result.fetchedRuleCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "testing-guidelines.md"),
      "---\ntargets: ['*']\n---\nUse Vitest.",
    );
  });

  it("should omit rule state for an npm source that only installs skills", async () => {
    const {
      fetchPackument,
      fetchTarball,
      getPackumentVersionDist,
      resolveNpmToken,
      resolvePackumentVersion,
    } = await import("./npm-client.js");
    const { extractPackageTarball } = await import("./npm-tar.js");
    const { writeNpmLockFile } = await import("./npm-sources-lock.js");
    vi.mocked(resolveNpmToken).mockReturnValue(undefined);
    vi.mocked(fetchPackument).mockResolvedValue({});
    vi.mocked(resolvePackumentVersion).mockReturnValue("1.0.0");
    vi.mocked(getPackumentVersionDist).mockReturnValue({
      tarball: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
      integrity: "sha512-example",
    });
    vi.mocked(fetchTarball).mockResolvedValue(Buffer.from("tarball"));
    vi.mocked(extractPackageTarball).mockReturnValue([
      { relativePath: "skills/example/SKILL.md", content: Buffer.from("# Example") },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "example", transport: "npm" }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    const locked = vi.mocked(writeNpmLockFile).mock.calls.at(-1)?.[0].lock.sources.example;
    expect(locked).toBeDefined();
    expect(locked).not.toHaveProperty("rules");
    expect(locked).not.toHaveProperty("ruleSelection");
    expect(locked).toMatchObject({ skillSelection: ["*"] });
  });

  it("should keep the executable bit of an npm skill's scripts", async () => {
    const {
      fetchPackument,
      fetchTarball,
      getPackumentVersionDist,
      resolveNpmToken,
      resolvePackumentVersion,
    } = await import("./npm-client.js");
    const { extractPackageTarball } = await import("./npm-tar.js");
    vi.mocked(resolveNpmToken).mockReturnValue(undefined);
    vi.mocked(fetchPackument).mockResolvedValue({});
    vi.mocked(resolvePackumentVersion).mockReturnValue("1.0.0");
    vi.mocked(getPackumentVersionDist).mockReturnValue({
      tarball: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
      integrity: "sha512-example",
    });
    vi.mocked(fetchTarball).mockResolvedValue(Buffer.from("tarball"));
    vi.mocked(extractPackageTarball).mockReturnValue([
      {
        relativePath: "skills/example/SKILL.md",
        content: Buffer.from("# Example"),
        executable: false,
      },
      {
        relativePath: "skills/example/scripts/run.sh",
        content: Buffer.from("#!/bin/sh"),
        executable: true,
      },
    ]);

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "example", transport: "npm" }],
      projectRoot: testDir,
    });

    const skillDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "example");
    expect(applyFileMode).toHaveBeenCalledTimes(1);
    expect(applyFileMode).toHaveBeenCalledWith(join(skillDir, "scripts", "run.sh"), 0o755);
  });

  it("should refetch an npm source when the skill selection is widened beyond the lockfile", async () => {
    const {
      fetchPackument,
      fetchTarball,
      getPackumentVersionDist,
      resolveNpmToken,
      resolvePackumentVersion,
    } = await import("./npm-client.js");
    const { extractPackageTarball } = await import("./npm-tar.js");
    const { readNpmLockFile, writeNpmLockFile } = await import("./npm-sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readNpmLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        example: {
          requestedVersion: "1.0.0",
          resolvedVersion: "1.0.0",
          integrity: "sha512-example",
          skills: { "skill-a": { integrity: "sha256-a" } },
          skillSelection: ["skill-a"],
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });
    vi.mocked(resolveNpmToken).mockReturnValue(undefined);
    vi.mocked(fetchPackument).mockResolvedValue({});
    vi.mocked(resolvePackumentVersion).mockReturnValue("1.0.0");
    vi.mocked(getPackumentVersionDist).mockReturnValue({
      tarball: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
      integrity: "sha512-example",
    });
    vi.mocked(fetchTarball).mockResolvedValue(Buffer.from("tarball"));
    vi.mocked(extractPackageTarball).mockReturnValue([
      { relativePath: "skills/skill-a/SKILL.md", content: Buffer.from("# A") },
      { relativePath: "skills/skill-b/SKILL.md", content: Buffer.from("# B") },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "example", transport: "npm", skills: ["skill-a", "skill-b"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(2);
    expect(fetchTarball).toHaveBeenCalled();
    expect(vi.mocked(writeNpmLockFile).mock.calls.at(-1)?.[0].lock.sources.example).toMatchObject({
      skillSelection: ["skill-a", "skill-b"],
      skillsPath: "skills",
    });
  });

  it("should refetch an npm source when the declared skills path differs from the lockfile", async () => {
    const {
      fetchPackument,
      fetchTarball,
      getPackumentVersionDist,
      resolveNpmToken,
      resolvePackumentVersion,
    } = await import("./npm-client.js");
    const { extractPackageTarball } = await import("./npm-tar.js");
    const { readNpmLockFile, writeNpmLockFile } = await import("./npm-sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readNpmLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        example: {
          requestedVersion: "1.0.0",
          resolvedVersion: "1.0.0",
          integrity: "sha512-example",
          skills: { "skill-a": { integrity: "sha256-a" } },
          skillSelection: ["*"],
          skillsPath: "skills",
        },
      },
    });
    // The locked skill is on disk, so only the path can force a re-fetch
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });
    vi.mocked(resolveNpmToken).mockReturnValue(undefined);
    vi.mocked(fetchPackument).mockResolvedValue({});
    vi.mocked(resolvePackumentVersion).mockReturnValue("1.0.0");
    vi.mocked(getPackumentVersionDist).mockReturnValue({
      tarball: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
      integrity: "sha512-example",
    });
    vi.mocked(fetchTarball).mockResolvedValue(Buffer.from("tarball"));
    vi.mocked(extractPackageTarball).mockReturnValue([
      { relativePath: "skills/skill-a/SKILL.md", content: Buffer.from("# A") },
      { relativePath: "exports/skills/skill-a/SKILL.md", content: Buffer.from("# Exported A") },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "example", transport: "npm", path: "exports/skills", skills: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(fetchTarball).toHaveBeenCalled();
    expect(writeFileBuffer).toHaveBeenCalledWith(
      join(curatedDir, "skill-a", "SKILL.md"),
      Buffer.from("# Exported A"),
    );
    expect(vi.mocked(writeNpmLockFile).mock.calls.at(-1)?.[0].lock.sources.example).toMatchObject({
      skillSelection: ["*"],
      skillsPath: "exports/skills",
    });
  });

  it("should honor ref and path fields for a GitHub source", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "exports/skills") {
          return [{ name: "my-skill", path: "exports/skills/my-skill", type: "dir" }];
        }
        if (path === "exports/skills/my-skill") {
          return [
            {
              name: "SKILL.md",
              path: "exports/skills/my-skill/SKILL.md",
              type: "file",
              size: 100,
            },
          ];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://github.com/org/repo",
          ref: "trusted-release",
          path: "exports/skills",
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(mockClientInstance.getDefaultBranch).not.toHaveBeenCalled();
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledWith(
      "org",
      "repo",
      "trusted-release",
    );
    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
      "org",
      "repo",
      "exports/skills",
      "abc123def456",
    );
  });

  it("should pass the decoded ref and path of an encoded GitHub URL source to the API", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "shared skills") {
          return [{ name: "my-skill", path: "shared skills/my-skill", type: "dir" }];
        }
        if (path === "shared skills/my-skill") {
          return [
            {
              name: "SKILL.md",
              path: "shared skills/my-skill/SKILL.md",
              type: "file",
              size: 100,
            },
          ];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo/tree/feature%2Fskills/shared%20skills" }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(mockClientInstance.getDefaultBranch).not.toHaveBeenCalled();
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledWith(
      "org",
      "repo",
      "feature/skills",
    );
    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
      "org",
      "repo",
      "shared skills",
      "abc123def456",
    );
  });

  it("should skip skills that exist locally", async () => {
    // Local skill "my-skill" exists
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path.endsWith("skills")) return true;
      return false;
    });
    vi.mocked(listSubdirectoryNames).mockResolvedValue(["my-skill"]);

    // Remote has same skill name
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    // Skill should be skipped since local takes precedence
    expect(result.fetchedSkillCount).toBe(0);
  });

  it("should respect skill filter", async () => {
    // Remote has two skills
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "skill-a", path: "skills/skill-a", type: "dir" },
            { name: "skill-b", path: "skills/skill-b", type: "dir" },
          ];
        }
        if (path === "skills/skill-a") {
          return [{ name: "SKILL.md", path: "skills/skill-a/SKILL.md", type: "file", size: 50 }];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", skills: ["skill-a"] }],
      projectRoot: testDir,
    });

    // Only skill-a should be fetched
    expect(result.fetchedSkillCount).toBe(1);
    const writeArgs = vi.mocked(writeFileContent).mock.calls.map((call) => call[0]);
    expect(writeArgs.some((p) => p.includes("skill-a"))).toBe(true);
    expect(writeArgs.some((p) => p.includes("skill-b"))).toBe(false);
  });

  it("should skip duplicate skills from later sources", async () => {
    // Both sources have "shared-skill"
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "shared-skill", path: "skills/shared-skill", type: "dir" }];
        }
        if (path === "skills/shared-skill") {
          return [
            { name: "SKILL.md", path: "skills/shared-skill/SKILL.md", type: "file", size: 50 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        { source: "https://github.com/org/repo-a" },
        { source: "https://github.com/org/repo-b" },
      ],
      projectRoot: testDir,
    });

    // First source fetches it, second source skips it
    expect(result.fetchedSkillCount).toBe(1);
  });

  it("should handle 404 for skills directory gracefully", async () => {
    const { GitHubClientError } = await import("./github-client.js");
    mockClientInstance.listDirectory.mockRejectedValue(new GitHubClientError("Not Found", 404));

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    // Should not throw, just skip the source
    expect(result.fetchedSkillCount).toBe(0);
    expect(result.sourcesProcessed).toBe(1);
    expect(result.failedSourceCount).toBe(1);
  });

  it("should re-resolve refs when updateSources is true", async () => {
    const { readLockFile } = await import("./sources-lock.js");

    // Pre-existing lock has a different SHA for the same source
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "old-locked-sha-should-be-ignored",
          skills: { "my-skill": { integrity: "sha256-xxx" } },
        },
      },
    });

    // Set up mock: remote has one skill
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [{ name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 }];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
      options: { updateSources: true },
    });

    // updateSources: true must resolve a fresh SHA instead of reusing the old lock entry.
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalled();
    expect(result.fetchedSkillCount).toBe(1);
  });

  it("should continue processing other sources when one source fails", async () => {
    let resolveCallCount = 0;
    mockClientInstance.resolveRefToSha.mockImplementation(async () => {
      resolveCallCount++;
      if (resolveCallCount === 1) {
        throw new Error("Network error");
      }
      return "abc123def456";
    });

    // Second source has a skill (first source will fail before listing)
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "good-skill", path: "skills/good-skill", type: "dir" }];
        }
        if (path === "skills/good-skill") {
          return [{ name: "SKILL.md", path: "skills/good-skill/SKILL.md", type: "file", size: 50 }];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        { source: "https://github.com/org/failing-repo" },
        { source: "https://github.com/org/good-repo" },
      ],
      projectRoot: testDir,
    });

    // Second source should succeed despite first failing
    expect(result.fetchedSkillCount).toBe(1);
    expect(result.sourcesProcessed).toBe(2);
    expect(result.failedSourceCount).toBe(1);
  });

  it("should handle GitLab source gracefully", async () => {
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "gitlab:org/repo" }],
      projectRoot: testDir,
    });

    // Should not throw, but log error and skip
    expect(result.fetchedSkillCount).toBe(0);
    expect(result.sourcesProcessed).toBe(1);
    expect(result.failedSourceCount).toBe(1);
  });

  it("should prune stale lockfile entries and preserve current sources", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");

    // Pre-existing lock has entries for both a removed and a current source
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/old-removed-repo": {
          resolvedRef: "old-sha",
          skills: { "old-skill": { integrity: "sha256-old" } },
        },
        "org/new-repo": {
          resolvedRef: "existing-sha",
          skills: { "kept-skill": { integrity: "sha256-kept" } },
        },
      },
    });

    // All locked skill dirs exist on disk (for SHA-match skip)
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path.includes("kept-skill")) return true;
      return false;
    });

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/new-repo" }],
      projectRoot: testDir,
    });

    // The written lock should NOT contain the old-removed-repo entry
    const writeCalls = vi.mocked(writeLockFile).mock.calls;
    expect(writeCalls.length).toBeGreaterThan(0);
    const writtenLock = writeCalls[0]![0].lock;
    expect(writtenLock.sources["org/old-removed-repo"]).toBeUndefined();
    // The current source should be preserved (normalized key)
    expect(writtenLock.sources["org/new-repo"]).toBeDefined();
  });

  it("should remove stale rules when all sources are removed", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const staleRulePath = join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "stale-rule.md");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/removed": {
          resolvedRef: "old-sha",
          skills: {},
          rules: { "stale-rule": { integrity: "sha256-old" } },
          ruleSelection: ["stale-rule"],
          rulesPath: "rules",
          resolvedRuleNames: ["stale-rule"],
        },
      },
    });
    vi.mocked(fileExists).mockImplementation(async (path) => path === staleRulePath);

    const result = await resolveAndFetchSources({ logger, sources: [], projectRoot: testDir });

    expect(result.sourcesProcessed).toBe(0);
    expect(removeFile).toHaveBeenCalledWith(staleRulePath);
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources).toEqual({});
  });

  it("should not remove stale artifacts in frozen mode", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/removed": {
          resolvedRef: "old-sha",
          skills: {},
          rules: { "stale-rule": { integrity: "sha256-old" } },
          ruleSelection: ["stale-rule"],
          rulesPath: "rules",
          resolvedRuleNames: ["stale-rule"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);

    await resolveAndFetchSources({
      logger,
      sources: [],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(removeFile).not.toHaveBeenCalled();
    expect(writeLockFile).not.toHaveBeenCalled();
  });

  it("should preserve unlisted lock entries when resolving only a newly added source", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/existing-repo": {
          resolvedRef: "existing-sha",
          skills: { "existing-skill": { integrity: "sha256-existing" } },
        },
        "org/new-repo": {
          resolvedRef: "stale-sha",
          skills: { "stale-skill": { integrity: "sha256-stale" } },
        },
      },
    });
    vi.mocked(directoryExists).mockResolvedValue(true);
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "new-skill", path: "skills/new-skill", type: "dir" }];
        }
        if (path === "skills/new-skill") {
          return [{ name: "SKILL.md", path: "skills/new-skill/SKILL.md", type: "file", size: 50 }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/new-repo" }],
      projectRoot: testDir,
      options: {
        updateSources: true,
        preserveUnlistedLockEntries: true,
        requireResolvedSkills: true,
      },
    });

    expect(result.failedSourceCount).toBe(0);
    const writeCalls = vi.mocked(writeLockFile).mock.calls;
    const writtenLock = writeCalls.at(-1)![0].lock;
    expect(writtenLock.sources["org/existing-repo"]).toBeDefined();
    expect(writtenLock.sources["org/new-repo"]).toBeDefined();
    expect(writtenLock.sources["org/new-repo"]?.skills["stale-skill"]).toBeUndefined();
    expect(removeDirectory).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "stale-skill"),
    );
    expect(removeDirectory).not.toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "existing-skill"),
    );
  });

  it("should not prune current sources even when config uses different URL format than lock key", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");

    // Lock stored under normalized key
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "sha-123",
          skills: { "my-skill": { integrity: "sha256-xxx" } },
        },
      },
    });

    // All locked skill dirs exist
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path.includes("my-skill")) return true;
      return false;
    });

    await resolveAndFetchSources({
      logger,
      // Config uses full URL but lock has normalized key
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    // Lockfile should be unchanged (not written) since SHA matches and nothing new
    const writeCalls = vi.mocked(writeLockFile).mock.calls;
    // Either not written (unchanged) or written with the entry preserved
    if (writeCalls.length > 0) {
      const writtenLock = writeCalls[0]![0].lock;
      expect(writtenLock.sources["org/repo"]).toBeDefined();
    }
  });

  it("should skip skill directories with path traversal characters in name", async () => {
    // Remote has skills with suspicious names
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "../../evil", path: "skills/../../evil", type: "dir" },
            { name: "good-skill", path: "skills/good-skill", type: "dir" },
          ];
        }
        if (path === "skills/good-skill") {
          return [{ name: "SKILL.md", path: "skills/good-skill/SKILL.md", type: "file", size: 50 }];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    // Only the good skill should be fetched; the traversal one is skipped
    expect(result.fetchedSkillCount).toBe(1);
    const writeArgs = vi.mocked(writeFileContent).mock.calls.map((call) => call[0]);
    expect(writeArgs.some((p) => p.includes("evil"))).toBe(false);
    expect(writeArgs.some((p) => p.includes("good-skill"))).toBe(true);
  });

  it("should throw when frozen and source not in lockfile", async () => {
    const { readLockFile } = await import("./sources-lock.js");

    vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });

    await expect(
      resolveAndFetchSources({
        logger,
        sources: [{ source: "https://github.com/org/repo" }],
        projectRoot: testDir,
        options: { frozen: true },
      }),
    ).rejects.toThrow("Frozen install failed");
    expect(mockClientInstance.getDefaultBranch).not.toHaveBeenCalled();
  });

  it("should report the empty-list hint instead of a lockfile mismatch in frozen mode", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["shared"], skills: [] }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.failedSourceCount).toBe(1);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to fetch source "org/repo": Error: `skills` is an empty list for org/repo. To take no skills from this source, omit `skills` and list only `rules`.',
    );
  });

  it("should still reject other uncovered sources in frozen mode when one source has an empty list", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });

    await expect(
      resolveAndFetchSources({
        logger,
        sources: [
          { source: "org/empty", skills: ["shared"], rules: [] },
          { source: "org/repo", skills: ["shared"] },
        ],
        projectRoot: testDir,
        options: { frozen: true },
      }),
    ).rejects.toThrow(
      "Frozen install failed: lockfile is missing entries or does not cover the declared selection for: org/repo.",
    );
  });

  it("should throw when frozen and requested rules are missing from the lockfile", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "sha-123",
          skills: {},
        },
      },
    });

    await expect(
      resolveAndFetchSources({
        logger,
        sources: [{ source: "org/repo", rules: ["testing-guidelines"] }],
        projectRoot: testDir,
        options: { frozen: true },
      }),
    ).rejects.toThrow("Frozen install failed");
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
  });

  it("should allow a frozen rule selection satisfied by a local rule", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "sha-123",
          skills: {},
          rules: {},
          ruleSelection: ["testing-guidelines"],
          rulesPath: "rules",
          resolvedRuleNames: ["testing-guidelines"],
        },
      },
    });
    await writeLocalRule({ projectRoot: testDir, name: "testing-guidelines" });
    mockClientInstance.listDirectory.mockResolvedValue([
      {
        name: "testing-guidelines.md",
        path: "rules/testing-guidelines.md",
        type: "file",
        size: 1,
      },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["testing-guidelines"] }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.failedSourceCount).toBe(0);
    expect(result.fetchedRuleCount).toBe(0);
  });

  it("should refetch when the declared rule selection differs from the lockfile", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "sha-123",
          skills: {},
          rules: { old: { integrity: "sha256-old" } },
          ruleSelection: ["old"],
          rulesPath: "rules",
          resolvedRuleNames: ["old"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "new.md", path: "rules/new.md", type: "file", size: 1 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["new"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(1);
    expect(mockClientInstance.listDirectory).toHaveBeenCalled();
    expect(removeFile).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, "old.md"),
    );
  });

  it("should refetch when an explicit rule selection changes to a wildcard", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "sha-123",
          skills: {},
          rules: { old: { integrity: computeRuleIntegrity("") } },
          ruleSelection: ["old"],
          rulesPath: "rules",
          resolvedRuleNames: ["old"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "old.md", path: "rules/old.md", type: "file", size: 1 },
      { name: "new.md", path: "rules/new.md", type: "file", size: 1 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(2);
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      ruleSelection: ["*"],
      resolvedRuleNames: ["old", "new"],
    });
  });

  it("should refetch when the declared skill selection is widened beyond the lockfile", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "skill-a": { integrity: "sha256-a" } },
          skillSelection: ["skill-a"],
        },
      },
    });
    // The locked skill is on disk, so only the selection can force a re-fetch
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "skill-a", path: "skills/skill-a", type: "dir" },
            { name: "skill-b", path: "skills/skill-b", type: "dir" },
          ];
        }
        if (path === "skills/skill-a" || path === "skills/skill-b") {
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", skills: ["skill-b", "skill-a"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(2);
    expect(mockClientInstance.listDirectory).toHaveBeenCalled();
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      skills: { "skill-a": expect.anything(), "skill-b": expect.anything() },
      skillSelection: ["skill-a", "skill-b"],
    });
  });

  it("should refetch when an explicit skill selection changes to a wildcard", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "skill-a": { integrity: "sha256-a" } },
          skillSelection: ["skill-a"],
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "skill-a", path: "skills/skill-a", type: "dir" },
            { name: "skill-b", path: "skills/skill-b", type: "dir" },
          ];
        }
        if (path === "skills/skill-a" || path === "skills/skill-b") {
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", skills: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(2);
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      skillSelection: ["*"],
    });
  });

  it("should skip re-fetch in frozen mode when a legacy lockfile without skillSelection locks every selected skill", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: {
            "skill-a": { integrity: seedCuratedSkill({ curatedDir, name: "skill-a" }) },
            "skill-b": { integrity: seedCuratedSkill({ curatedDir, name: "skill-b" }) },
          },
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a") || path === join(curatedDir, "skill-b");
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", skills: ["skill-a"] }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
  });

  it("should refetch a legacy lockfile entry once to record its skill selection", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "skill-a": { integrity: "sha256-a" } },
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "skill-a", path: "skills/skill-a", type: "dir" },
            { name: "skill-b", path: "skills/skill-b", type: "dir" },
          ];
        }
        if (path === "skills/skill-a" || path === "skills/skill-b") {
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        }
        return [];
      },
    );

    // The lock was written for an explicit list that is now a wildcard; a
    // legacy entry cannot tell, so the ref is fetched again and the field recorded.
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(2);
    // The ref is taken from the lock, not re-resolved over the network.
    expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
      "org",
      "repo",
      "skills",
      "locked-sha-123",
    );
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      resolvedRef: "locked-sha-123",
      skillSelection: ["*"],
    });
  });

  it("should refetch when a legacy lockfile without skillSelection lacks a newly selected skill", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "skill-a": { integrity: "sha256-a" } },
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "skill-a", path: "skills/skill-a", type: "dir" },
            { name: "skill-b", path: "skills/skill-b", type: "dir" },
          ];
        }
        if (path === "skills/skill-a" || path === "skills/skill-b") {
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", skills: ["skill-a", "skill-b"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(2);
    expect(mockClientInstance.listDirectory).toHaveBeenCalled();
  });

  it("should throw when frozen and the skill selection is widened beyond the lockfile", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "skill-a": { integrity: "sha256-a" } },
          skillSelection: ["skill-a"],
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });

    await expect(
      resolveAndFetchSources({
        logger,
        sources: [{ source: "https://github.com/org/repo", skills: ["skill-a", "skill-b"] }],
        projectRoot: testDir,
        options: { frozen: true },
      }),
    ).rejects.toThrow("Frozen install failed");
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(writeLockFile).not.toHaveBeenCalled();
  });

  it("should refetch when the declared skills path differs from the lockfile", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { demo: { integrity: "sha256-demo" } },
          skillSelection: ["*"],
          skillsPath: "skills",
        },
      },
    });
    // The locked skill is on disk, so only the path can force a re-fetch
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "demo");
    });
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "other") {
          return [{ name: "demo", path: "other/demo", type: "dir" }];
        }
        if (path === "other/demo") {
          return [{ name: "SKILL.md", path: "other/demo/SKILL.md", type: "file", size: 10 }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", path: "other", skills: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
      "org",
      "repo",
      "other",
      "locked-sha-123",
    );
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      skillSelection: ["*"],
      skillsPath: "other",
    });
  });

  it("should reuse the lockfile when the skills path embedded in the source matches it", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo:exports/skills": {
          resolvedRef: "locked-sha-123",
          skills: { demo: { integrity: seedCuratedSkill({ curatedDir, name: "demo" }) } },
          skillSelection: ["*"],
          skillsPath: "exports/skills",
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "demo");
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo:exports/skills", skills: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
  });

  it("should throw when frozen and the declared skills path differs from the lockfile", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { demo: { integrity: "sha256-demo" } },
          skillSelection: ["*"],
          skillsPath: "skills",
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "demo");
    });

    await expect(
      resolveAndFetchSources({
        logger,
        sources: [{ source: "https://github.com/org/repo", path: "does-not-exist", skills: ["*"] }],
        projectRoot: testDir,
        options: { frozen: true },
      }),
    ).rejects.toThrow("Frozen install failed");
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(writeLockFile).not.toHaveBeenCalled();
  });

  it("should skip re-fetch in frozen mode when a lockfile entry has no recorded skills path", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { demo: { integrity: seedCuratedSkill({ curatedDir, name: "demo" }) } },
          skillSelection: ["*"],
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "demo");
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", skills: ["*"] }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
  });

  it("should refetch a lockfile entry without a recorded skills path once to record it", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://github.com/org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { demo: { integrity: "sha256-demo" } },
          skillSelection: ["*"],
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "demo");
    });
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "demo", path: "skills/demo", type: "dir" }];
        }
        if (path === "skills/demo") {
          return [{ name: "SKILL.md", path: "skills/demo/SKILL.md", type: "file", size: 10 }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo", skills: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    // The ref is taken from the lock, not re-resolved over the network.
    expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      resolvedRef: "locked-sha-123",
      skillsPath: "skills",
    });
  });

  it("should fetch skills when a rules-only lock entry gains a wildcard skill selection", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          skills: {},
          rules: { rule: { integrity: computeRuleIntegrity("") } },
          ruleSelection: ["rule"],
          rulesPath: "rules",
          resolvedRuleNames: ["rule"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "rules") {
          return [{ name: "rule.md", path: "rules/rule.md", type: "file", size: 1 }];
        }
        if (path === "skills") {
          return [{ name: "skill-a", path: "skills/skill-a", type: "dir" }];
        }
        if (path === "skills/skill-a") {
          return [{ name: "SKILL.md", path: "skills/skill-a/SKILL.md", type: "file", size: 10 }];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", skills: ["*"], rules: ["rule"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      skills: { "skill-a": expect.anything() },
      skillSelection: ["*"],
      ruleSelection: ["rule"],
    });
  });

  it("should throw when frozen and a rules-only lock entry gains a wildcard skill selection", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          skills: {},
          rules: { rule: { integrity: computeRuleIntegrity("") } },
          ruleSelection: ["rule"],
          rulesPath: "rules",
          resolvedRuleNames: ["rule"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);

    await expect(
      resolveAndFetchSources({
        logger,
        sources: [{ source: "org/repo", skills: ["*"], rules: ["rule"] }],
        projectRoot: testDir,
        options: { frozen: true },
      }),
    ).rejects.toThrow("Frozen install failed");
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
  });

  it("should preserve the locked skill selection across a rules-only refetch", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    const skillIntegrity = seedCuratedSkill({ curatedDir, name: "skill-a" });
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "skill-a": { integrity: skillIntegrity } },
          skillSelection: ["skill-a"],
          skillsPath: "skills",
        },
      },
    });
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "skill-a");
    });
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "rule.md", path: "rules/rule.md", type: "file", size: 1 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", skills: ["skill-a"], rules: ["rule"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(result.fetchedRuleCount).toBe(1);
    expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources["org/repo"]).toMatchObject({
      skills: { "skill-a": { integrity: skillIntegrity } },
      skillSelection: ["skill-a"],
      ruleSelection: ["rule"],
    });
  });

  it("should refetch when a cached rule fails its integrity check", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "sha-123",
          skills: {},
          rules: { rule: { integrity: computeRuleIntegrity("expected") } },
          ruleSelection: ["rule"],
          rulesPath: "rules",
          resolvedRuleNames: ["rule"],
        },
      },
    });
    vi.mocked(fileExists).mockResolvedValue(true);
    vi.mocked(readFileContent).mockResolvedValue("tampered");
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "rule.md", path: "rules/rule.md", type: "file", size: 1 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", rules: ["rule"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedRuleCount).toBe(1);
    expect(mockClientInstance.listDirectory).toHaveBeenCalled();
  });

  it("should succeed in frozen mode when lockfile covers all sources and skills exist on disk", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);

    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "sha-123",
          skills: { "my-skill": { integrity: "sha256-xxx" } },
        },
      },
    });

    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path === join(curatedDir, "my-skill")) return true;
      return false;
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(result.sourcesProcessed).toBe(1);
  });

  it("should fetch missing locked skills in frozen mode without writing lockfile", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");

    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "sha-123",
          skills: {
            "missing-skill": {
              integrity: computeSkillIntegrity([
                { path: "SKILL.md", content: "locked skill content" },
              ]),
            },
          },
        },
      },
    });

    // Skill dir does not exist on disk
    vi.mocked(directoryExists).mockResolvedValue(false);

    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "missing-skill", path: "skills/missing-skill", type: "dir" }];
        }
        if (path === "skills/missing-skill") {
          return [
            { name: "SKILL.md", path: "skills/missing-skill/SKILL.md", type: "file", size: 42 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("locked skill content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result).toEqual({
      fetchedSkillCount: 1,
      fetchedRuleCount: 0,
      fetchedCommandCount: 0,
      fetchedSubagentCount: 0,
      sourcesProcessed: 1,
      failedSourceCount: 0,
    });
    // The locked commit is not re-resolved, but before anything is fetched at
    // it, it is checked against the default branch of a source that declares
    // no ref.
    expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
    expect(mockClientInstance.compareCommits).toHaveBeenCalledWith({
      owner: "org",
      repo: "repo",
      base: "main",
      head: "sha-123",
    });
    expect(writeLockFile).not.toHaveBeenCalled();
  });

  it("should warn when computed integrity differs from locked hash", async () => {
    const { readLockFile } = await import("./sources-lock.js");

    // Lock has a source with a specific integrity hash
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "my-skill": { integrity: "sha256-old-hash" } },
        },
      },
    });

    // Skill dir is missing on disk so re-fetch is triggered
    vi.mocked(directoryExists).mockResolvedValue(false);

    // Mock: remote has one skill with different content than what was locked
    mockClientInstance.resolveRefToSha.mockResolvedValue("locked-sha-123");
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [{ name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 }];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("tampered content");

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    // Should have warned about integrity mismatch
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Integrity mismatch"));
  });

  it("should re-resolve a GitHub source whose declared ref differs from the locked requestedRef", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          requestedRef: "main",
          skills: { "my-skill": { integrity: "sha256-old-hash" } },
        },
      },
    });
    mockClientInstance.resolveRefToSha.mockResolvedValue("new-sha-456");
    mockClientInstance.listDirectory.mockResolvedValue([]);

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", ref: "v2" }],
      projectRoot: testDir,
    });

    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledWith("org", "repo", "v2");
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
      "org",
      "repo",
      expect.anything(),
      "locked-sha-123",
    );
  });

  it("should refuse under --frozen when the declared ref differs from the locked requestedRef", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          requestedRef: "main",
          skills: { "my-skill": { integrity: "sha256-old-hash" } },
        },
      },
    });

    await expect(
      resolveAndFetchSources({
        logger,
        sources: [{ source: "org/repo", ref: "v2" }],
        projectRoot: testDir,
        options: { frozen: true },
      }),
    ).rejects.toThrow(
      /declared ref does not match the lockfile for: org\/repo \(declared=v2, lock=main\)/,
    );
    expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
  });

  it("should re-resolve a git source whose declared ref differs from the locked requestedRef", async () => {
    const { fetchSkillFiles, resolveRefToSha } = await import("./git-client.js");
    const { readLockFile } = await import("./sources-lock.js");
    const source = "https://example.com/team/assets.git";
    const newSha = "a".repeat(40);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        [source]: {
          requestedRef: "main",
          resolvedRef: "b".repeat(40),
          skills: { shared: { integrity: "sha256-old-skill" } },
        },
      },
    });
    vi.mocked(resolveRefToSha).mockResolvedValue(newSha);
    vi.mocked(fetchSkillFiles).mockResolvedValue([]);

    await resolveAndFetchSources({
      logger,
      sources: [{ source, transport: "git", ref: "release" }],
      projectRoot: testDir,
    });

    expect(resolveRefToSha).toHaveBeenCalledWith(source, "release");
    expect(fetchSkillFiles).toHaveBeenCalledWith(
      expect.objectContaining({ url: source, ref: "release", resolvedRef: newSha }),
    );
  });

  it("should keep the locked commit of an entry that records no requestedRef", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          skills: { "my-skill": { integrity: "sha256-old-hash" } },
        },
      },
    });
    // The curated skill is missing on disk, so it is fetched again at the
    // locked commit and the entry is written back.
    vi.mocked(directoryExists).mockResolvedValue(false);
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [{ name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 }];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("skill content");

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", ref: "v2" }],
      projectRoot: testDir,
    });
    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
      "org",
      "repo",
      "skills",
      "locked-sha-123",
    );
    const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock;
    expect(writtenLock?.sources["org/repo"]).toMatchObject({
      resolvedRef: "locked-sha-123",
      requestedRef: "v2",
    });

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", ref: "v2" }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
  });

  it("should keep the locked commit when the declared ref is dropped", async () => {
    // Without a declared ref the locked requestedRef is the default branch it
    // resolved to, which cannot be told from a dropped ref offline.
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          requestedRef: "v1",
          skills: { "my-skill": { integrity: "sha256-old-hash" } },
        },
      },
    });
    mockClientInstance.listDirectory.mockResolvedValue([]);

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo" }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
  });

  it("should re-resolve git-transport rules whose declared ref differs from the locked requestedRef", async () => {
    const { fetchSkillFiles, resolveRefToSha } = await import("./git-client.js");
    const { readLockFile } = await import("./sources-lock.js");
    const source = "https://example.com/team/rules.git";
    const newSha = "a".repeat(40);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        [source]: {
          requestedRef: "main",
          resolvedRef: "b".repeat(40),
          skills: {},
          rules: { "testing-guidelines": { integrity: computeRuleIntegrity("old rule") } },
          ruleSelection: ["testing-guidelines"],
          rulesPath: "exports/rules",
          resolvedRuleNames: ["testing-guidelines"],
        },
      },
    });
    vi.mocked(resolveRefToSha).mockResolvedValue(newSha);
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      {
        relativePath: "testing-guidelines.md",
        content: "---\ntargets: ['*']\n---\nUse Vitest.",
        size: 50,
      },
    ]);

    await resolveAndFetchSources({
      logger,
      sources: [
        {
          source,
          transport: "git",
          ref: "release",
          rules: ["testing-guidelines"],
          rulesPath: "exports/rules",
        },
      ],
      projectRoot: testDir,
    });

    expect(resolveRefToSha).toHaveBeenCalledWith(source, "release");
    expect(fetchSkillFiles).toHaveBeenCalledWith(
      expect.objectContaining({ url: source, ref: "release", resolvedRef: newSha }),
    );
  });

  describe("a locked commit and the history of the declared ref", () => {
    const LOCKED_SHA = "e".repeat(40);
    const SOURCE = "trusted-org/skills";
    const LOCKED_CONTENT = "# demo\nfrom the locked commit\n";

    async function lockDemoSkill(params: {
      source?: string;
      requestedRef?: string;
      integrity?: string;
    }): Promise<void> {
      const { readLockFile } = await import("./sources-lock.js");
      const { source = SOURCE, requestedRef, integrity = "" } = params;
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [source]: {
            ...(requestedRef === undefined ? {} : { requestedRef }),
            resolvedRef: LOCKED_SHA,
            skills: { demo: { integrity } },
            skillSelection: ["demo"],
            skillsPath: "skills",
          },
        },
      });
    }

    beforeEach(() => {
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return [{ name: "demo", path: "skills/demo", type: "dir" }];
          }
          if (path === "skills/demo") {
            return [{ name: "SKILL.md", path: "skills/demo/SKILL.md", type: "file", size: 30 }];
          }
          if (path === "rules") {
            return [{ name: "guide.md", path: "rules/guide.md", type: "file", size: 1 }];
          }
          return [];
        },
      );
      mockClientInstance.getFileContent.mockResolvedValue(LOCKED_CONTENT);
    });

    it.each([
      { requestedRef: "main", frozen: false, status: "diverged" },
      { requestedRef: "main", frozen: true, status: "diverged" },
      { requestedRef: undefined, frozen: false, status: "diverged" },
      { requestedRef: undefined, frozen: true, status: "diverged" },
      // A commit made on top of the ref, such as a pull request's.
      { requestedRef: "main", frozen: true, status: "ahead" },
    ])(
      "refuses a GitHub commit outside it and fetches nothing at it (requestedRef=$requestedRef, frozen=$frozen, $status)",
      async ({ requestedRef, frozen, status }) => {
        await lockDemoSkill({ requestedRef });
        mockClientInstance.compareCommits.mockResolvedValue(status);

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source: SOURCE, ref: "main", skills: ["demo"] }],
          projectRoot: testDir,
          options: { frozen },
        });

        expect(result.failedSourceCount).toBe(1);
        // The ref is the base: comparing the other way round would have GitHub
        // list every commit made since the pin.
        expect(mockClientInstance.compareCommits).toHaveBeenCalledWith({
          owner: "trusted-org",
          repo: "skills",
          base: "main",
          head: LOCKED_SHA,
        });
        // Neither the prefetch nor the serial pass lists or downloads anything at it.
        expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
        expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
        expect(writeFileContent).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining(
            `rulesync.lock pins ${SOURCE} to ${LOCKED_SHA}, but that commit is not in the history of "main" (${status}). Run 'rulesync install --update' to re-resolve it.`,
          ),
        );
      },
    );

    it.each([
      { requestedRef: LOCKED_SHA },
      { requestedRef: "attacker:main" },
      { requestedRef: "main" },
    ])(
      "checks a GitHub commit against the default branch, never the locked requestedRef $requestedRef, when no ref is declared",
      async ({ requestedRef }) => {
        await lockDemoSkill({ requestedRef });
        mockClientInstance.getDefaultBranch.mockResolvedValue("trunk");
        mockClientInstance.compareCommits.mockResolvedValue("diverged");

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source: SOURCE, skills: ["demo"] }],
          projectRoot: testDir,
          options: { frozen: true },
        });

        expect(result.failedSourceCount).toBe(1);
        // The prefetch and the serial pass share one request.
        expect(mockClientInstance.compareCommits).toHaveBeenCalledTimes(1);
        expect(mockClientInstance.compareCommits).toHaveBeenCalledWith({
          owner: "trusted-org",
          repo: "skills",
          base: "trunk",
          head: LOCKED_SHA,
        });
        expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
        expect(writeFileContent).not.toHaveBeenCalled();
      },
    );

    it.each(["identical", "behind"])(
      "fetches at a GitHub commit the history holds (%s)",
      async (status) => {
        await lockDemoSkill({ requestedRef: "main" });
        mockClientInstance.compareCommits.mockResolvedValue(status);

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source: SOURCE, ref: "main", skills: ["demo"] }],
          projectRoot: testDir,
          options: { frozen: true },
        });

        expect(result.failedSourceCount).toBe(0);
        expect(result.fetchedSkillCount).toBe(1);
        expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
          "trusted-org",
          "skills",
          "skills",
          LOCKED_SHA,
        );
        expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
        expect(writeFileContent).toHaveBeenCalledWith(
          join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "demo", "SKILL.md"),
          LOCKED_CONTENT,
        );
      },
    );

    it("does not ask the remote about a locked commit whose curated skills are reused", async () => {
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      const integrity = seedCuratedSkill({ curatedDir, name: "demo" });
      await lockDemoSkill({ integrity });
      vi.mocked(directoryExists).mockImplementation(
        async (path: string) => path === join(curatedDir, "demo"),
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: SOURCE, skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(0);
      expect(mockClientInstance.compareCommits).not.toHaveBeenCalled();
      expect(mockClientInstance.getDefaultBranch).not.toHaveBeenCalled();
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: "a lookup that found nothing",
        statusCode: 404,
        detail: "Not Found",
        message: `rulesync.lock pins ${SOURCE} to ${LOCKED_SHA}, but GitHub could not compare it with "main", which may have been deleted (`,
      },
      {
        name: "a rate limit",
        statusCode: 403,
        detail: "API rate limit exceeded",
        message: `Failed to check the commit rulesync.lock pins ${SOURCE} to (${LOCKED_SHA}) against "main": `,
      },
      {
        name: "a network failure",
        statusCode: undefined,
        detail: "fetch failed",
        message: `Failed to check the commit rulesync.lock pins ${SOURCE} to (${LOCKED_SHA}) against "main": `,
      },
    ])(
      "fails a locked GitHub commit it cannot compare after $name, pointing to --update only when GitHub knows no such commit",
      async ({ statusCode, detail, message }) => {
        const { GitHubClientError } = await import("./github-client.js");
        await lockDemoSkill({ requestedRef: "main" });
        mockClientInstance.compareCommits.mockRejectedValue(
          new GitHubClientError(detail, statusCode),
        );

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source: SOURCE, ref: "main", skills: ["demo"] }],
          projectRoot: testDir,
          options: { frozen: true },
        });

        expect(result.failedSourceCount).toBe(1);
        expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
        const errors = vi.mocked(logger.error).mock.calls.map(([text]) => String(text));
        expect(errors).toContainEqual(expect.stringContaining(message));
        expect(errors).toContainEqual(expect.stringContaining(detail));
        expect(errors.some((text) => text.includes("--update"))).toBe(statusCode === 404);
      },
    );

    it("requires a locked GitHub commit to be the commit a source declares, without asking GitHub", async () => {
      const declaredSha = "d".repeat(40);
      await lockDemoSkill({});

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: SOURCE, ref: declaredSha, skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(1);
      expect(mockClientInstance.compareCommits).not.toHaveBeenCalled();
      expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          `rulesync.lock pins ${SOURCE} to ${LOCKED_SHA}, but the source declares the commit ${declaredSha}.`,
        ),
      );
    });

    it("fetches at a locked GitHub commit the source declares", async () => {
      await lockDemoSkill({});

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: SOURCE, ref: LOCKED_SHA, skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(1);
      expect(mockClientInstance.compareCommits).toHaveBeenCalledWith({
        owner: "trusted-org",
        repo: "skills",
        base: LOCKED_SHA,
        head: LOCKED_SHA,
      });
    });

    it.each([{ frozen: false }, { frozen: true }])(
      "fails, and removes nothing, when GitHub does not find the commit a source declares (frozen=$frozen)",
      async ({ frozen }) => {
        const { GitHubClientError } = await import("./github-client.js");
        const { writeLockFile } = await import("./sources-lock.js");
        await lockDemoSkill({});
        // A deleted or now private repository: every request answers 404.
        const notFound = new GitHubClientError("Not Found", 404);
        mockClientInstance.compareCommits.mockRejectedValue(notFound);
        mockClientInstance.listDirectory.mockRejectedValue(notFound);

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source: SOURCE, ref: LOCKED_SHA, skills: ["demo"] }],
          projectRoot: testDir,
          options: { frozen },
        });

        expect(result.failedSourceCount).toBe(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining("GitHub could not compare it with"),
        );
        expect(removeDirectory).not.toHaveBeenCalled();
        for (const [{ lock }] of vi.mocked(writeLockFile).mock.calls) {
          expect(Object.values(lock.sources)[0]?.skills).toHaveProperty("demo");
        }
      },
    );

    it.each(["attacker:main", "main...attacker:main", "main..v2"])(
      "refuses the declared GitHub ref %s without asking GitHub",
      async (ref) => {
        await lockDemoSkill({ requestedRef: ref });

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source: SOURCE, ref, skills: ["demo"] }],
          projectRoot: testDir,
        });

        expect(result.failedSourceCount).toBe(1);
        expect(mockClientInstance.compareCommits).not.toHaveBeenCalled();
        expect(mockClientInstance.resolveRefToSha).not.toHaveBeenCalled();
        expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ref ${JSON.stringify(ref)} for ${SOURCE}`),
        );
      },
    );

    it("records the default branch, not the ref the lock names, for a locked GitHub commit", async () => {
      const { writeLockFile } = await import("./sources-lock.js");
      await lockDemoSkill({ requestedRef: "attacker:main" });
      mockClientInstance.getDefaultBranch.mockResolvedValue("trunk");
      mockClientInstance.compareCommits.mockResolvedValue("behind");

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: SOURCE, skills: ["demo"] }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources[SOURCE]).toMatchObject({
        requestedRef: "trunk",
        resolvedRef: LOCKED_SHA,
      });
    });

    it.each([
      { name: "an unlocked source", locked: false, updateSources: false },
      { name: "a source updated with --update", locked: true, updateSources: true },
    ])("does not compare the commit of $name", async ({ locked, updateSources }) => {
      const { readLockFile } = await import("./sources-lock.js");
      if (locked) {
        await lockDemoSkill({ requestedRef: "main" });
      } else {
        vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });
      }
      mockClientInstance.resolveRefToSha.mockResolvedValue("f".repeat(40));

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: SOURCE, ref: "main", skills: ["demo"], rules: ["guide"] }],
        projectRoot: testDir,
        options: { updateSources },
      });

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(1);
      expect(mockClientInstance.compareCommits).not.toHaveBeenCalled();
    });

    it("refuses locked GitHub rules outside it", async () => {
      const { readLockFile } = await import("./sources-lock.js");
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [SOURCE]: {
            requestedRef: "main",
            resolvedRef: LOCKED_SHA,
            skills: {},
            rules: { guide: { integrity: "" } },
            ruleSelection: ["guide"],
            rulesPath: "rules",
            resolvedRuleNames: ["guide"],
          },
        },
      });
      mockClientInstance.compareCommits.mockResolvedValue("ahead");

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: SOURCE, ref: "main", rules: ["guide"] }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
      expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
      expect(writeFileContent).not.toHaveBeenCalled();
    });

    it("clones the default branch, never the locked requestedRef, to check a locked git commit", async () => {
      const { fetchSkillFiles, resolveDefaultRef } = await import("./git-client.js");
      const source = "https://example.com/team/skills.git";
      await lockDemoSkill({ source, requestedRef: "pr-branch" });
      vi.mocked(resolveDefaultRef).mockResolvedValueOnce({ ref: "main", sha: "f".repeat(40) });
      vi.mocked(fetchSkillFiles).mockResolvedValueOnce([
        { relativePath: join("demo", "SKILL.md"), content: LOCKED_CONTENT, size: 30 },
      ]);

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(0);
      expect(fetchSkillFiles).toHaveBeenCalledTimes(1);
      expect(fetchSkillFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          url: source,
          ref: "main",
          resolvedRef: LOCKED_SHA,
          refTip: "f".repeat(40),
        }),
      );
    });

    it("resolves the declared ref before it clones it to check a locked git commit", async () => {
      const { fetchSkillFiles, resolveDefaultRef, resolveRefTarget } =
        await import("./git-client.js");
      const source = "https://example.com/team/skills.git";
      await lockDemoSkill({ source });
      vi.mocked(resolveRefTarget).mockResolvedValueOnce({ sha: "f".repeat(40), isTag: false });
      vi.mocked(fetchSkillFiles).mockResolvedValueOnce([
        { relativePath: join("demo", "SKILL.md"), content: LOCKED_CONTENT, size: 30 },
      ]);

      await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", ref: "release", skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(resolveDefaultRef).not.toHaveBeenCalled();
      expect(resolveRefTarget).toHaveBeenCalledWith(source, "release");
      // The clone must start at the commit the ref resolved to: a branch
      // named like a tag would otherwise stand in for it.
      expect(fetchSkillFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          url: source,
          ref: "release",
          resolvedRef: LOCKED_SHA,
          refTip: "f".repeat(40),
        }),
      );
    });

    it("refuses a locked git commit of a declared ref that names both a branch and a tag", async () => {
      const { fetchSkillFiles, GitRefError, resolveRefTarget } = await import("./git-client.js");
      const source = "https://example.com/team/skills.git";
      await lockDemoSkill({ source, requestedRef: "v1" });
      vi.mocked(resolveRefTarget).mockRejectedValueOnce(
        new GitRefError(
          `Ref "v1" is ambiguous in ${source}: a branch and a tag of that name point at different commits.`,
        ),
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", ref: "v1", skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(1);
      expect(fetchSkillFiles).not.toHaveBeenCalled();
      expect(writeFileContent).not.toHaveBeenCalled();
      // The remote answered: credentials are not what is wrong.
      expect(logger.info).not.toHaveBeenCalledWith(
        expect.stringContaining("Check your git credentials"),
      );
    });

    it.each([
      {
        name: "a clone of a ref that moved",
        refError: true,
        message: `Cloned "main" of https://example.com/team/skills.git at ${"b".repeat(40)}, but it was resolved to ${"f".repeat(40)}: it may have moved meanwhile, so try again.`,
      },
      {
        name: "a failed clone",
        refError: false,
        message: "Failed to fetch skill files from https://example.com/team/skills.git",
      },
    ])("gives the git credentials hint only when it may help: $name", async (testCase) => {
      const { fetchSkillFiles, GitClientError, GitRefError, resolveRefTarget } =
        await import("./git-client.js");
      const source = "https://example.com/team/skills.git";
      await lockDemoSkill({ source, requestedRef: "main" });
      vi.mocked(resolveRefTarget).mockResolvedValueOnce({ sha: "f".repeat(40), isTag: false });
      vi.mocked(fetchSkillFiles).mockRejectedValueOnce(
        testCase.refError
          ? new GitRefError(testCase.message)
          : new GitClientError(testCase.message),
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", ref: "main", skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(testCase.message));
      const hinted = vi
        .mocked(logger.info)
        .mock.calls.some(([text]) => String(text).includes("Check your git credentials"));
      expect(hinted).toBe(!testCase.refError);
    });

    it("refuses a locked git commit that is not the commit of the declared tag", async () => {
      const { fetchSkillFiles, resolveRefTarget } = await import("./git-client.js");
      const source = "https://example.com/team/skills.git";
      await lockDemoSkill({ source, requestedRef: "v1" });
      vi.mocked(resolveRefTarget).mockResolvedValueOnce({ sha: "f".repeat(40), isTag: true });

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", ref: "v1", skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(1);
      expect(fetchSkillFiles).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          `rulesync.lock pins ${source} to ${LOCKED_SHA}, but the tag "v1" points at ${"f".repeat(40)}. Run 'rulesync install --update' to re-resolve it.`,
        ),
      );
    });

    it("fetches a locked git commit that is the commit of the declared tag", async () => {
      const { fetchSkillFiles, resolveRefTarget } = await import("./git-client.js");
      const source = "https://example.com/team/skills.git";
      await lockDemoSkill({ source, requestedRef: "v1" });
      vi.mocked(resolveRefTarget).mockResolvedValueOnce({ sha: LOCKED_SHA, isTag: true });
      vi.mocked(fetchSkillFiles).mockResolvedValueOnce([
        { relativePath: join("demo", "SKILL.md"), content: LOCKED_CONTENT, size: 30 },
      ]);

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", ref: "v1", skills: ["demo"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(0);
      expect(fetchSkillFiles).toHaveBeenCalledWith(
        expect.objectContaining({ ref: "v1", resolvedRef: LOCKED_SHA, refTip: LOCKED_SHA }),
      );
    });

    it("records the default branch, not the ref the lock names, for a locked git commit", async () => {
      const { writeLockFile } = await import("./sources-lock.js");
      const { fetchSkillFiles, resolveDefaultRef } = await import("./git-client.js");
      const source = "https://example.com/team/skills.git";
      await lockDemoSkill({ source, requestedRef: "pr-branch" });
      vi.mocked(resolveDefaultRef).mockResolvedValueOnce({ ref: "main", sha: "f".repeat(40) });
      vi.mocked(fetchSkillFiles).mockResolvedValueOnce([
        { relativePath: join("demo", "SKILL.md"), content: LOCKED_CONTENT, size: 30 },
      ]);

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", skills: ["demo"] }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      // The lock key drops the ".git" suffix.
      expect(
        vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources[
          "https://example.com/team/skills"
        ],
      ).toMatchObject({
        requestedRef: "main",
        resolvedRef: LOCKED_SHA,
      });
    });

    it("checks a locked git commit once for all the features of a source", async () => {
      const { readLockFile } = await import("./sources-lock.js");
      const { fetchSkillFiles, resolveRefTarget } = await import("./git-client.js");
      const source = "https://example.com/team/assets.git";
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [source]: {
            requestedRef: "main",
            resolvedRef: LOCKED_SHA,
            skills: { demo: { integrity: "" } },
            skillSelection: ["demo"],
            skillsPath: "skills",
            rules: { guide: { integrity: "" } },
            ruleSelection: ["guide"],
            rulesPath: "rules",
            resolvedRuleNames: ["guide"],
          },
        },
      });
      vi.mocked(resolveRefTarget).mockResolvedValueOnce({ sha: "f".repeat(40), isTag: false });
      vi.mocked(fetchSkillFiles)
        .mockResolvedValueOnce([
          { relativePath: join("demo", "SKILL.md"), content: LOCKED_CONTENT, size: 30 },
        ])
        .mockResolvedValueOnce([{ relativePath: "guide.md", content: "# guide\n", size: 8 }]);

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", ref: "main", skills: ["demo"], rules: ["guide"] }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(resolveRefTarget).toHaveBeenCalledTimes(1);
      expect(fetchSkillFiles).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ resolvedRef: LOCKED_SHA, refTip: "f".repeat(40) }),
      );
      expect(fetchSkillFiles).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ ref: "main", resolvedRef: LOCKED_SHA, refTip: undefined }),
      );
    });

    it("refuses locked git rules outside the history of the ref and points to --update", async () => {
      const { readLockFile } = await import("./sources-lock.js");
      const { fetchSkillFiles, GitCommitNotInHistoryError, resolveRefTarget } =
        await import("./git-client.js");
      const source = "https://example.com/team/rules.git";
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [source]: {
            requestedRef: "main",
            resolvedRef: LOCKED_SHA,
            skills: {},
            rules: { guide: { integrity: "" } },
            ruleSelection: ["guide"],
            rulesPath: "rules",
            resolvedRuleNames: ["guide"],
          },
        },
      });
      vi.mocked(resolveRefTarget).mockResolvedValueOnce({ sha: "f".repeat(40), isTag: false });
      vi.mocked(fetchSkillFiles).mockRejectedValueOnce(
        new GitCommitNotInHistoryError(
          `Commit ${LOCKED_SHA} is not in the history of "main" in ${source}`,
        ),
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", ref: "main", rules: ["guide"] }],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(result.failedSourceCount).toBe(1);
      expect(writeFileContent).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          `rulesync.lock pins ${source} to ${LOCKED_SHA}, but that commit is not in the history of "main". Run 'rulesync install --update' to re-resolve it.`,
        ),
      );
    });

    it.each([false, true])(
      "points to --update when a locked git commit is not in the history of the ref (frozen=%s)",
      async (frozen) => {
        const { fetchSkillFiles, GitCommitNotInHistoryError, resolveRefTarget } =
          await import("./git-client.js");
        const source = "https://example.com/team/skills.git";
        await lockDemoSkill({ source, requestedRef: "main" });
        vi.mocked(resolveRefTarget).mockResolvedValueOnce({ sha: "f".repeat(40), isTag: false });
        vi.mocked(fetchSkillFiles).mockRejectedValueOnce(
          new GitCommitNotInHistoryError(
            `Commit ${LOCKED_SHA} is not in the history of "main" in ${source}`,
          ),
        );

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source, transport: "git", ref: "main", skills: ["demo"] }],
          projectRoot: testDir,
          options: { frozen },
        });

        expect(result.failedSourceCount).toBe(1);
        expect(writeFileContent).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining(
            `rulesync.lock pins ${source} to ${LOCKED_SHA}, but that commit is not in the history of "main". Run 'rulesync install --update' to re-resolve it.`,
          ),
        );
        expect(logger.info).not.toHaveBeenCalledWith(
          expect.stringContaining("Check your git credentials"),
        );
      },
    );
  });

  describe("an npm lock entry and the declared ref", () => {
    async function mockNpmPackage(params: {
      locked: { requestedVersion?: string; resolvedVersion: string };
      integrity?: string;
    }): Promise<void> {
      const {
        fetchPackument,
        fetchTarball,
        getPackumentVersionDist,
        resolveNpmToken,
        resolvePackumentVersion,
      } = await import("./npm-client.js");
      const { extractPackageTarball } = await import("./npm-tar.js");
      const { readNpmLockFile } = await import("./npm-sources-lock.js");
      vi.mocked(readNpmLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          "acme-skills": {
            ...params.locked,
            skills: { demo: { integrity: params.integrity ?? "sha256-old" } },
            skillSelection: ["demo"],
            skillsPath: "skills",
          },
        },
      });
      vi.mocked(resolveNpmToken).mockReturnValue(undefined);
      vi.mocked(fetchPackument).mockResolvedValue({});
      vi.mocked(resolvePackumentVersion).mockReturnValue("2.0.0");
      vi.mocked(getPackumentVersionDist).mockReturnValue({
        tarball: "https://registry.npmjs.org/acme-skills/-/acme-skills-2.0.0.tgz",
        integrity: "sha512-acme",
      });
      vi.mocked(fetchTarball).mockResolvedValue(Buffer.from("tarball"));
      vi.mocked(extractPackageTarball).mockReturnValue([
        { relativePath: "skills/demo/SKILL.md", content: Buffer.from("# demo 2.0.0\n") },
      ]);
    }

    const DRIFTED_LOCKS = [
      {
        name: "resolved for another version",
        locked: { requestedVersion: "1.0.0", resolvedVersion: "1.0.0" },
        lock: "1.0.0",
      },
      {
        name: "resolved to another version than the one it records",
        locked: { requestedVersion: "2.0.0", resolvedVersion: "1.0.0" },
        lock: "2.0.0",
      },
    ];

    it.each(["v2.0.0", "=2.0.0", "= v2.0.0 "])(
      "reads the declared ref %j as the exact version it names",
      async (ref) => {
        const sources = [
          { source: "acme-skills", transport: "npm" as const, ref, skills: ["demo"] },
        ];
        const { fetchPackument, resolvePackumentVersion } = await import("./npm-client.js");
        // A lock that names the declared ref but pins another version.
        await mockNpmPackage({ locked: { requestedVersion: ref, resolvedVersion: "1.0.0" } });
        await expect(
          resolveAndFetchSources({
            logger,
            sources,
            projectRoot: testDir,
            options: { frozen: true },
          }),
        ).rejects.toThrow("declared ref does not match the lockfile for: acme-skills");
        expect(fetchPackument).not.toHaveBeenCalled();

        await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
        expect(resolvePackumentVersion).toHaveBeenCalledWith(
          expect.objectContaining({ requested: "2.0.0" }),
        );
      },
    );

    it.each(DRIFTED_LOCKS)(
      "resolves the declared version again when the lock was $name",
      async ({ locked }) => {
        const { fetchTarball, resolvePackumentVersion } = await import("./npm-client.js");
        const { writeNpmLockFile } = await import("./npm-sources-lock.js");
        const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
        // The locked skill is on disk with its locked content, so only the ref
        // can force the fetch.
        const integrity = seedCuratedSkill({ curatedDir, name: "demo" });
        await mockNpmPackage({ locked, integrity });
        vi.mocked(directoryExists).mockImplementation(
          async (path: string) => path === join(curatedDir, "demo"),
        );

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source: "acme-skills", transport: "npm", ref: "2.0.0", skills: ["demo"] }],
          projectRoot: testDir,
        });

        expect(result.failedSourceCount).toBe(0);
        expect(resolvePackumentVersion).toHaveBeenCalledWith(
          expect.objectContaining({ requested: "2.0.0" }),
        );
        expect(fetchTarball).toHaveBeenCalledWith(
          expect.objectContaining({
            tarballUrl: "https://registry.npmjs.org/acme-skills/-/acme-skills-2.0.0.tgz",
          }),
        );
        expect(writeFileBuffer).toHaveBeenCalledWith(
          join(curatedDir, "demo", "SKILL.md"),
          Buffer.from("# demo 2.0.0\n"),
        );
        expect(
          vi.mocked(writeNpmLockFile).mock.calls.at(-1)?.[0].lock.sources["acme-skills"],
        ).toMatchObject({ requestedVersion: "2.0.0", resolvedVersion: "2.0.0" });
      },
    );

    it.each(DRIFTED_LOCKS)("fails --frozen when the lock was $name", async ({ locked, lock }) => {
      const { fetchPackument } = await import("./npm-client.js");
      await mockNpmPackage({ locked });

      await expect(
        resolveAndFetchSources({
          logger,
          sources: [{ source: "acme-skills", transport: "npm", ref: "2.0.0", skills: ["demo"] }],
          projectRoot: testDir,
          options: { frozen: true },
        }),
      ).rejects.toThrow(
        `Frozen install failed: declared ref does not match the lockfile for: acme-skills (declared=2.0.0, lock=${lock}, resolved=1.0.0).`,
      );
      expect(fetchPackument).not.toHaveBeenCalled();
    });

    it.each([
      { ref: undefined, locked: { requestedVersion: "latest", resolvedVersion: "1.0.0" } },
      { ref: "beta", locked: { requestedVersion: "beta", resolvedVersion: "1.1.0-beta.1" } },
      { ref: "1.0.0", locked: { requestedVersion: "1.0.0", resolvedVersion: "1.0.0" } },
      { ref: undefined, locked: { resolvedVersion: "1.0.0" } },
      { ref: "v1.0.0", locked: { requestedVersion: "v1.0.0", resolvedVersion: "1.0.0" } },
      { ref: "1.0.0", locked: { requestedVersion: "=1.0.0", resolvedVersion: "1.0.0" } },
    ])(
      "keeps reusing a lock written for the declared ref $ref under --frozen ($locked.resolvedVersion)",
      async ({ ref, locked }) => {
        const { fetchPackument } = await import("./npm-client.js");
        const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
        const integrity = seedCuratedSkill({ curatedDir, name: "demo" });
        await mockNpmPackage({ locked, integrity });
        vi.mocked(directoryExists).mockImplementation(
          async (path: string) => path === join(curatedDir, "demo"),
        );

        const result = await resolveAndFetchSources({
          logger,
          sources: [
            { source: "acme-skills", transport: "npm", skills: ["demo"], ...(ref && { ref }) },
          ],
          projectRoot: testDir,
          options: { frozen: true },
        });

        expect(result.failedSourceCount).toBe(0);
        expect(fetchPackument).not.toHaveBeenCalled();
      },
    );
  });

  it("should refuse an integrity mismatch under --frozen without writing the skill", async () => {
    const { readLockFile } = await import("./sources-lock.js");

    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha-123",
          requestedRef: "main",
          skills: { "my-skill": { integrity: "sha256-old-hash" } },
        },
      },
    });
    vi.mocked(directoryExists).mockResolvedValue(false);
    mockClientInstance.resolveRefToSha.mockResolvedValue("locked-sha-123");
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
        }
        if (path === "skills/my-skill") {
          return [{ name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 100 }];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("tampered content");

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.failedSourceCount).toBe(1);
    expect(result.fetchedSkillCount).toBe(0);

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Refusing to install it under --frozen"),
    );
    expect(writeFileContent).not.toHaveBeenCalledWith(
      expect.stringContaining("my-skill"),
      "tampered content",
    );
  });

  it("should preserve lock entries for skipped skills", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");

    // Lock has two skills for this source
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "locked-sha",
          skills: {
            "local-skill": { integrity: "sha256-local" },
            "remote-skill": { integrity: "sha256-remote" },
          },
        },
      },
    });

    // local-skill exists locally, so it will be skipped
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path.endsWith("skills")) return true;
      return false;
    });
    vi.mocked(listSubdirectoryNames).mockResolvedValue(["local-skill"]);

    // remote-skill doesn't exist on disk, so SHA-match skip fails and re-fetch happens
    // Remote has only remote-skill
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "local-skill", path: "skills/local-skill", type: "dir" },
            { name: "remote-skill", path: "skills/remote-skill", type: "dir" },
          ];
        }
        if (path === "skills/remote-skill") {
          return [
            {
              name: "SKILL.md",
              path: "skills/remote-skill/SKILL.md",
              type: "file",
              size: 50,
            },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("content");

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://github.com/org/repo" }],
      projectRoot: testDir,
    });

    // The written lock should still have both skills
    const writeCalls = vi.mocked(writeLockFile).mock.calls;
    expect(writeCalls.length).toBeGreaterThan(0);
    const writtenLock = writeCalls[0]![0].lock;
    const sourceEntry = writtenLock.sources["org/repo"];
    expect(sourceEntry).toBeDefined();
    // local-skill should be preserved from locked entry (it was skipped due to local precedence)
    expect(sourceEntry?.skills["local-skill"]).toBeDefined();
    // remote-skill should have been re-fetched with new integrity
    expect(sourceEntry?.skills["remote-skill"]).toBeDefined();
  });

  it("should fetch skills via git transport", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "abc123def456" });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "my-skill/SKILL.md", content: "# My Skill", size: 100 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://dev.azure.com/org/project/_git/repo", transport: "git" }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "my-skill", "SKILL.md"),
      "# My Skill",
    );
  });

  it("should use explicit ref and path for git transport", async () => {
    const { resolveRefToSha, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveRefToSha).mockResolvedValue("def456abc789");
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "my-skill/SKILL.md", content: "# Custom Path", size: 50 },
    ]);

    await resolveAndFetchSources({
      logger,
      sources: [
        { source: "file:///local/clone", transport: "git", ref: "develop", path: "exports/skills" },
      ],
      projectRoot: testDir,
    });

    expect(vi.mocked(resolveRefToSha)).toHaveBeenCalledWith("file:///local/clone", "develop");
    expect(vi.mocked(fetchSkillFiles)).toHaveBeenCalledWith({
      url: "file:///local/clone",
      ref: "develop",
      resolvedRef: "def456abc789",
      skillsPath: "exports/skills",
      logger,
    });
  });

  it("should error in frozen mode when git source lockfile entry lacks requestedRef", async () => {
    const { readLockFile } = await import("./sources-lock.js");

    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://dev.azure.com/org/_git/repo": {
          resolvedRef: "a".repeat(40),
          skills: { "my-skill": { integrity: "sha256-x" } },
        },
      },
    });

    // Skill dir missing so SHA-match skip fails
    vi.mocked(directoryExists).mockResolvedValue(false);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://dev.azure.com/org/_git/repo", transport: "git" }],
      projectRoot: testDir,
      options: { frozen: true },
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("missing requestedRef"));
  });

  it("should skip re-fetch for git transport when locked SHA matches and skills exist", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const { fetchSkillFiles } = await import("./git-client.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);

    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://dev.azure.com/org/_git/repo": {
          resolvedRef: "b".repeat(40),
          requestedRef: "main",
          skills: {
            "cached-skill": { integrity: seedCuratedSkill({ curatedDir, name: "cached-skill" }) },
          },
          skillSelection: ["*"],
          skillsPath: "skills",
        },
      },
    });

    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path === join(curatedDir, "cached-skill")) return true;
      return false;
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://dev.azure.com/org/_git/repo", transport: "git" }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(vi.mocked(fetchSkillFiles)).not.toHaveBeenCalled();
  });

  it("should refetch for git transport when the declared skills path differs from the lockfile", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const { fetchSkillFiles, resolveDefaultRef, resolveRefToSha } = await import("./git-client.js");
    const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
    const lockedSha = "b".repeat(40);
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "c".repeat(40) });

    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://dev.azure.com/org/_git/repo": {
          resolvedRef: lockedSha,
          requestedRef: "main",
          skills: { "cached-skill": { integrity: "sha256-cached" } },
          skillSelection: ["*"],
          skillsPath: "skills",
        },
      },
    });
    // The locked skill is on disk, so only the path can force a re-fetch
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      return path === join(curatedDir, "cached-skill");
    });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "cached-skill/SKILL.md", content: "exported", size: 10 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        { source: "https://dev.azure.com/org/_git/repo", transport: "git", path: "exports/skills" },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(vi.mocked(resolveRefToSha)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchSkillFiles)).toHaveBeenCalledWith(
      expect.objectContaining({
        ref: "main",
        resolvedRef: lockedSha,
        refTip: "c".repeat(40),
        skillsPath: "exports/skills",
      }),
    );
    expect(
      vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock.sources[
        "https://dev.azure.com/org/_git/repo"
      ],
    ).toMatchObject({ resolvedRef: lockedSha, skillsPath: "exports/skills" });
  });

  it("should apply skill filter for git transport", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "c".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "skill-a/SKILL.md", content: "A", size: 10 },
      { relativePath: "skill-b/SKILL.md", content: "B", size: 10 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://dev.azure.com/org/_git/repo",
          transport: "git",
          skills: ["skill-a"],
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    const writeArgs = vi.mocked(writeFileContent).mock.calls.map((call) => call[0]);
    expect(writeArgs.some((p) => p.includes("skill-a"))).toBe(true);
    expect(writeArgs.some((p) => p.includes("skill-b"))).toBe(false);
  });

  it("should skip git transport skill when local skill takes precedence", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "d".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "local-skill/SKILL.md", content: "remote", size: 10 },
    ]);

    // local-skill exists locally
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path.endsWith("skills")) return true;
      return false;
    });
    vi.mocked(listSubdirectoryNames).mockResolvedValue(["local-skill"]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://dev.azure.com/org/_git/repo", transport: "git" }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(writeFileContent).not.toHaveBeenCalled();
  });

  it("should skip duplicate git transport skill from later source", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "e".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "shared-skill/SKILL.md", content: "content", size: 10 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        { source: "https://dev.azure.com/org/_git/repo-a", transport: "git" },
        { source: "https://dev.azure.com/org/_git/repo-b", transport: "git" },
      ],
      projectRoot: testDir,
    });

    // First source fetches it, second source skips it
    expect(result.fetchedSkillCount).toBe(1);
  });

  it("should warn on integrity mismatch for git transport skill", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const { fetchSkillFiles } = await import("./git-client.js");
    const lockedSha = "f".repeat(40);

    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://dev.azure.com/org/_git/repo": {
          resolvedRef: lockedSha,
          requestedRef: "main",
          skills: { "my-skill": { integrity: "sha256-original" } },
        },
      },
    });

    // Skill dir missing so re-fetch is triggered
    vi.mocked(directoryExists).mockResolvedValue(false);
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "my-skill/SKILL.md", content: "tampered", size: 10 },
    ]);

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://dev.azure.com/org/_git/repo", transport: "git" }],
      projectRoot: testDir,
    });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Integrity mismatch"));
  });

  it("should handle GitClientError gracefully and continue processing", async () => {
    const { GitClientError } = await import("./git-client.js");
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");

    let callCount = 0;
    vi.mocked(resolveDefaultRef).mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        throw new GitClientError("git is not installed or not found in PATH");
      }
      return { ref: "main", sha: "a".repeat(40) };
    });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "good-skill/SKILL.md", content: "ok", size: 10 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        { source: "https://dev.azure.com/org/_git/failing", transport: "git" },
        { source: "https://dev.azure.com/org/_git/good", transport: "git" },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(result.sourcesProcessed).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("not installed"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("Hint"));
  });

  it("should drop renamed/deleted skills from lockfile when upstream removes them", async () => {
    const { readLockFile, writeLockFile } = await import("./sources-lock.js");
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");

    // Lock has "old-skill" from a previous install
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "https://dev.azure.com/org/_git/repo": {
          resolvedRef: "a".repeat(40),
          requestedRef: "main",
          skills: { "old-skill": { integrity: "sha256-old" } },
        },
      },
    });

    // Remote now has "new-skill" instead of "old-skill" (renamed upstream)
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "b".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "new-skill/SKILL.md", content: "renamed", size: 10 },
    ]);

    vi.mocked(directoryExists).mockResolvedValue(false);

    await resolveAndFetchSources({
      logger,
      sources: [{ source: "https://dev.azure.com/org/_git/repo", transport: "git" }],
      projectRoot: testDir,
    });

    // The lockfile should contain only "new-skill", not "old-skill"
    const writeCalls = vi.mocked(writeLockFile).mock.calls;
    expect(writeCalls).toHaveLength(1);
    const writtenLock = writeCalls[0]![0].lock;
    const sourceEntry = Object.values(writtenLock.sources)[0]!;
    expect(sourceEntry.skills).toHaveProperty("new-skill");
    expect(sourceEntry.skills).not.toHaveProperty("old-skill");
  });

  it("should install single-skill repo with SKILL.md at path root", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "SKILL.md", content: "# Humanizer", size: 50 },
      { relativePath: "README.md", content: "docs", size: 20 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://dev.azure.com/org/_git/humanizer",
          transport: "git",
          path: "",
          skills: ["humanizer"],
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "humanizer", "SKILL.md"),
      "# Humanizer",
    );
  });

  it("should install root SKILL.md when git source has metadata directories", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "SKILL.md", content: "# Humanizer", size: 50 },
      { relativePath: "README.md", content: "docs", size: 20 },
      { relativePath: ".claude-plugin/plugin.json", content: "{}", size: 2 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://github.com/blader/humanizer",
          transport: "git",
          path: ".",
          skills: ["humanizer"],
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "humanizer", "SKILL.md"),
      "# Humanizer",
    );
  });

  it("should still handle classic subdirectory skill structure", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "b".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "humanizer/SKILL.md", content: "# Humanizer", size: 50 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://dev.azure.com/org/_git/repo",
          transport: "git",
          skills: ["humanizer"],
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "humanizer", "SKILL.md"),
      "# Humanizer",
    );
  });

  it("should not install root-level files when skills filter is wildcard", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "c".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "SKILL.md", content: "# Skill", size: 50 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://dev.azure.com/org/_git/single-skill-repo",
          transport: "git",
          // no skills → defaults to ["*"]
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(writeFileContent).not.toHaveBeenCalled();
  });

  it("should not install explicit root fallback without root SKILL.md", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "c".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "README.md", content: "docs", size: 20 },
      { relativePath: ".claude-plugin/plugin.json", content: "{}", size: 2 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://github.com/blader/humanizer",
          transport: "git",
          path: ".",
          skills: ["humanizer"],
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(writeFileContent).not.toHaveBeenCalled();
  });

  it("should install each top-level directory as a skill for path '.' with wildcard filter", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "d".repeat(40) });
    // Whole-repo fetch (path: ".") returns multiple top-level skill directories
    // plus a root-level file that must be ignored under the wildcard filter.
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "README.md", content: "root docs", size: 20 },
      { relativePath: "skill-a/SKILL.md", content: "# Skill A", size: 50 },
      { relativePath: "skill-b/SKILL.md", content: "# Skill B", size: 50 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://dev.azure.com/org/_git/multi-skill-repo",
          transport: "git",
          path: ".",
          skills: ["*"],
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(2);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "skill-a", "SKILL.md"),
      "# Skill A",
    );
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "skill-b", "SKILL.md"),
      "# Skill B",
    );
    // The root-level README.md must not be installed as a skill.
    expect(writeFileContent).not.toHaveBeenCalledWith(
      expect.stringContaining(join("README.md")),
      expect.anything(),
    );
  });

  it("should install single-skill repo with SKILL.md at path root via github transport", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return [
            { name: "SKILL.md", path: "skills/SKILL.md", type: "file", size: 50 },
            { name: "README.md", path: "skills/README.md", type: "file", size: 20 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, path: string) => {
        if (path === "skills/SKILL.md") return "# Humanizer";
        if (path === "skills/README.md") return "docs";
        return "";
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/humanizer:skills", skills: ["humanizer"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "humanizer", "SKILL.md"),
      "# Humanizer",
    );
  });

  it("should install root SKILL.md when github source has metadata directories", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === ".") {
          return [
            { name: "SKILL.md", path: "SKILL.md", type: "file", size: 50 },
            { name: "README.md", path: "README.md", type: "file", size: 20 },
            { name: ".claude-plugin", path: ".claude-plugin", type: "dir", size: 0 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, path: string) => {
        if (path === "SKILL.md") return "# Humanizer";
        if (path === "README.md") return "docs";
        return "";
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/humanizer:.", skills: ["humanizer"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "humanizer", "SKILL.md"),
      "# Humanizer",
    );
  });

  it("should clean a locked root fallback before writing its replacement", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/humanizer:.": {
          resolvedRef: "locked-sha",
          skills: { humanizer: { integrity: "sha256-old" } },
          skillSelection: ["humanizer"],
          skillsPath: ".",
        },
      },
    });
    // The concurrent prefetch and the serial pass each ask once whether the
    // locked skill is still on disk (it is not, so both fetch); the clean that
    // follows is the third check and finds the directory to remove.
    let skillDirectoryCheckCount = 0;
    vi.mocked(directoryExists).mockImplementation(async (path: string) => {
      if (path.endsWith(join("humanizer"))) {
        skillDirectoryCheckCount += 1;
        return skillDirectoryCheckCount > 2;
      }
      return false;
    });
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "SKILL.md", path: "SKILL.md", type: "file", size: 50 },
    ]);
    mockClientInstance.getFileContent.mockResolvedValue("# Replacement");

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/humanizer:.", skills: ["humanizer"] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(0);
    const skillPath = join(
      testDir,
      RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
      "humanizer",
      "SKILL.md",
    );
    const writeIndex = vi
      .mocked(writeFileContent)
      .mock.calls.findIndex(([path]) => path === skillPath);
    expect(writeIndex).toBeGreaterThanOrEqual(0);
    expect(vi.mocked(removeDirectory).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(writeFileContent).mock.invocationCallOrder[writeIndex]!,
    );
  });

  it("installs the root SKILL.md under the requested name when real skill dirs coexist and the requested skill is absent", async () => {
    // Locks the (intended) widened-fallback behavior: when the repository has
    // real skill dirs plus an incidental root SKILL.md and the caller requests a
    // skill name that matches no dir, the root is installed under the requested
    // name.
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === ".") {
          return [
            { name: "other-skill", path: "other-skill", type: "dir", size: 0 },
            { name: "SKILL.md", path: "SKILL.md", type: "file", size: 50 },
            { name: "README.md", path: "README.md", type: "file", size: 20 },
          ];
        }
        return [];
      },
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_o: string, _r: string, path: string) => {
        if (path === "SKILL.md") return "# Root Skill";
        if (path === "README.md") return "docs";
        return "";
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo:.", skills: ["nonexistent"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "nonexistent", "SKILL.md"),
      "# Root Skill",
    );
  });

  it("does not fetch root files when the requested skill is absent and there is no root SKILL.md", async () => {
    // The fallback (and its full root-file fetch) must be short-circuited when the
    // directory listing shows no root SKILL.md — nothing would be installed, so no
    // root content should be fetched.
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) => {
        if (path === ".") {
          return [
            { name: "other-skill", path: "other-skill", type: "dir", size: 0 },
            { name: "README.md", path: "README.md", type: "file", size: 20 },
          ];
        }
        return [];
      },
    );

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo:.", skills: ["nonexistent"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(0);
    expect(writeFileContent).not.toHaveBeenCalled();
    // No root file contents are fetched because the fallback is short-circuited.
    expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
  });

  it("should treat backslash-separated git paths as nested skill files", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "d".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "humanizer\\SKILL.md", content: "# Humanizer", size: 50 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://dev.azure.com/org/_git/repo",
          transport: "git",
          skills: ["humanizer"],
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedSkillCount).toBe(1);
    expect(writeFileContent).toHaveBeenCalledWith(
      join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, "humanizer", "SKILL.md"),
      "# Humanizer",
    );
  });

  describe("source paths shared by the fetch and the lockfile", () => {
    // Each case installs once, then installs again against the lockfile the
    // first run wrote. The first run proves which path the transport fetched
    // from and which path the lockfile recorded; the second proves the lock
    // comparison accepts that recorded path, so the two cannot drift apart.
    const githubCases = [
      { name: "plain", entry: { source: "org/repo" }, fetchPath: "skills", lockPath: "skills" },
      {
        name: "embedded",
        entry: { source: "org/repo:exports/skills" },
        fetchPath: "exports/skills",
        lockPath: "exports/skills",
      },
      {
        name: "custom path",
        entry: { source: "org/repo", path: "custom/skills/" },
        fetchPath: "custom/skills/",
        lockPath: "custom/skills",
      },
      {
        name: "custom path over an embedded one",
        entry: { source: "org/repo:exports/skills", path: "custom" },
        fetchPath: "custom",
        lockPath: "custom",
      },
      {
        // The fetch gets the empty path as declared (the repository root); only
        // the lockfile records its normalized form.
        name: "empty path",
        entry: { source: "org/repo", path: "" },
        fetchPath: "",
        lockPath: ".",
      },
    ];

    it.each(githubCases)(
      "uses one skills path for the github transport ($name)",
      async ({ entry, fetchPath, lockPath }) => {
        const { readLockFile, writeLockFile } = await import("./sources-lock.js");
        const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
        vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });
        mockClientInstance.listDirectory.mockImplementation(
          async (_owner: string, _repo: string, path: string) => {
            if (path === fetchPath) {
              return [{ name: "demo", path: `${lockPath}/demo`, type: "dir" }];
            }
            if (path === `${lockPath}/demo`) {
              return [
                { name: "SKILL.md", path: `${lockPath}/demo/SKILL.md`, type: "file", size: 10 },
              ];
            }
            return [];
          },
        );

        const first = await resolveAndFetchSources({
          logger,
          sources: [{ ...entry, skills: ["*"] }],
          projectRoot: testDir,
        });

        expect(first.fetchedSkillCount).toBe(1);
        expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
          "org",
          "repo",
          fetchPath,
          "abc123def456",
        );
        const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock;
        expect(Object.values(writtenLock?.sources ?? {})).toEqual([
          expect.objectContaining({ skillsPath: lockPath }),
        ]);

        vi.mocked(readLockFile).mockResolvedValue(writtenLock!);
        vi.mocked(directoryExists).mockImplementation(async (path: string) => {
          return path === join(curatedDir, "demo");
        });
        mockClientInstance.listDirectory.mockClear();

        const second = await resolveAndFetchSources({
          logger,
          sources: [{ ...entry, skills: ["*"] }],
          projectRoot: testDir,
          options: { frozen: true },
        });

        expect(second.fetchedSkillCount).toBe(0);
        expect(second.failedSourceCount).toBe(0);
        expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
      },
    );

    const gitSource = "https://example.com/team/skills.git";
    const gitCases = [
      {
        name: "plain",
        source: gitSource,
        path: undefined,
        fetchPath: "skills",
        lockPath: "skills",
      },
      {
        name: "custom path",
        source: gitSource,
        path: "custom/skills/",
        fetchPath: "custom/skills/",
        lockPath: "custom/skills",
      },
      {
        // Only the github transport reads a path embedded in the source spec.
        name: "source shaped like an embedded path",
        source: "org/repo:sub",
        path: undefined,
        fetchPath: "skills",
        lockPath: "skills",
      },
    ];

    it.each(gitCases)(
      "uses one skills path for the git transport ($name)",
      async ({ source, path, fetchPath, lockPath }) => {
        const { readLockFile, writeLockFile } = await import("./sources-lock.js");
        const { fetchSkillFiles, resolveDefaultRef } = await import("./git-client.js");
        const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
        const entry = { source, transport: "git" as const, path, skills: ["*"] };
        vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });
        vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
        vi.mocked(fetchSkillFiles).mockResolvedValue([
          { relativePath: "demo/SKILL.md", content: "# Demo", size: 10 },
        ]);

        const first = await resolveAndFetchSources({
          logger,
          sources: [entry],
          projectRoot: testDir,
        });

        expect(first.fetchedSkillCount).toBe(1);
        expect(fetchSkillFiles).toHaveBeenCalledWith(
          expect.objectContaining({ skillsPath: fetchPath }),
        );
        const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock;
        expect(Object.values(writtenLock?.sources ?? {})).toEqual([
          expect.objectContaining({ skillsPath: lockPath }),
        ]);

        vi.mocked(readLockFile).mockResolvedValue(writtenLock!);
        vi.mocked(directoryExists).mockImplementation(async (dirPath: string) => {
          return dirPath === join(curatedDir, "demo");
        });
        vi.mocked(fetchSkillFiles).mockClear();

        const second = await resolveAndFetchSources({
          logger,
          sources: [entry],
          projectRoot: testDir,
          options: { frozen: true },
        });

        expect(second.fetchedSkillCount).toBe(0);
        expect(second.failedSourceCount).toBe(0);
        expect(fetchSkillFiles).not.toHaveBeenCalled();
      },
    );

    const npmCases = [
      {
        name: "plain",
        source: "example",
        path: undefined,
        filePrefix: "skills",
        lockPath: "skills",
      },
      {
        name: "custom path",
        source: "example",
        path: "custom/skills/",
        filePrefix: "custom/skills",
        lockPath: "custom/skills",
      },
      {
        // An npm package name cannot hold a ":", so the closest look-alike of
        // an embedded `owner/repo` spec is a scoped name. It must not be read
        // as one: the default `skills` directory is still the one selected.
        name: "scoped name shaped like owner/repo",
        source: "@org/repo",
        path: undefined,
        filePrefix: "skills",
        lockPath: "skills",
      },
    ];

    it.each(npmCases)(
      "uses one skills path for the npm transport ($name)",
      async ({ source, path, filePrefix, lockPath }) => {
        const {
          fetchPackument,
          fetchTarball,
          getPackumentVersionDist,
          resolveNpmToken,
          resolvePackumentVersion,
        } = await import("./npm-client.js");
        const { extractPackageTarball } = await import("./npm-tar.js");
        const { readNpmLockFile, writeNpmLockFile } = await import("./npm-sources-lock.js");
        const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
        const entry = { source, transport: "npm" as const, path, skills: ["*"] };
        vi.mocked(readNpmLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });
        vi.mocked(resolveNpmToken).mockReturnValue(undefined);
        vi.mocked(fetchPackument).mockResolvedValue({});
        vi.mocked(resolvePackumentVersion).mockReturnValue("1.0.0");
        vi.mocked(getPackumentVersionDist).mockReturnValue({
          tarball: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
          integrity: "sha512-example",
        });
        vi.mocked(fetchTarball).mockResolvedValue(Buffer.from("tarball"));
        const asset = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff]);
        vi.mocked(extractPackageTarball).mockReturnValue([
          { relativePath: `${filePrefix}/demo/asset.gz`, content: asset },
          { relativePath: `${filePrefix}/demo/SKILL.md`, content: Buffer.from("# Demo") },
          { relativePath: "elsewhere/other/SKILL.md", content: Buffer.from("# Other") },
        ]);

        const first = await resolveAndFetchSources({
          logger,
          sources: [entry],
          projectRoot: testDir,
        });

        expect(first.fetchedSkillCount).toBe(1);
        expect(writeFileBuffer).toHaveBeenCalledWith(
          join(curatedDir, "demo", "SKILL.md"),
          Buffer.from("# Demo"),
        );
        expect(writtenFiles.get(join(curatedDir, "demo", "asset.gz"))).toEqual(asset);
        const writtenLock = vi.mocked(writeNpmLockFile).mock.calls.at(-1)?.[0].lock;
        expect(Object.values(writtenLock?.sources ?? {})).toEqual([
          expect.objectContaining({ skillsPath: lockPath }),
        ]);

        vi.mocked(readNpmLockFile).mockResolvedValue(writtenLock!);
        vi.mocked(directoryExists).mockImplementation(async (dirPath: string) => {
          return dirPath === join(curatedDir, "demo");
        });
        vi.mocked(fetchTarball).mockClear();

        const second = await resolveAndFetchSources({
          logger,
          sources: [entry],
          projectRoot: testDir,
          options: { frozen: true },
        });

        expect(second.fetchedSkillCount).toBe(0);
        expect(second.failedSourceCount).toBe(0);
        expect(fetchTarball).not.toHaveBeenCalled();
      },
    );

    const ruleContent = "---\ntargets: ['*']\n---\nUse Vitest.";
    const rulesCases = [
      { transport: "github" as const, source: "org/repo" },
      { transport: "git" as const, source: "https://example.com/team/rules.git" },
    ];

    it.each(rulesCases)(
      "uses one rules path for the $transport transport",
      async ({ transport, source }) => {
        const { readLockFile, writeLockFile } = await import("./sources-lock.js");
        const { fetchSkillFiles, resolveDefaultRef } = await import("./git-client.js");
        const curatedDir = join(testDir, RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH);
        const entry = { source, transport, rules: ["*"], rulesPath: "custom/rules/" };
        vi.mocked(readLockFile).mockResolvedValue({ lockfileVersion: 1, sources: {} });
        mockClientInstance.listDirectory.mockResolvedValue([
          { name: "testing.md", path: "custom/rules/testing.md", type: "file", size: 1 },
        ]);
        mockClientInstance.getFileContent.mockResolvedValue(ruleContent);
        vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
        vi.mocked(fetchSkillFiles).mockResolvedValue([
          { relativePath: "testing.md", content: ruleContent, size: 10 },
        ]);
        const fetchCalls = () =>
          transport === "git"
            ? vi.mocked(fetchSkillFiles).mock.calls.map(([params]) => params.skillsPath)
            : mockClientInstance.listDirectory.mock.calls.map((call: unknown[]) => call[2]);

        const first = await resolveAndFetchSources({
          logger,
          sources: [entry],
          projectRoot: testDir,
        });

        expect(first.fetchedRuleCount).toBe(1);
        expect(fetchCalls()).toEqual(["custom/rules/"]);
        const writtenLock = vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock;
        expect(Object.values(writtenLock?.sources ?? {})).toEqual([
          expect.objectContaining({ rulesPath: "custom/rules" }),
        ]);

        vi.mocked(readLockFile).mockResolvedValue(writtenLock!);
        vi.mocked(fileExists).mockImplementation(async (filePath: string) => {
          return filePath === join(curatedDir, "testing.md");
        });
        vi.mocked(readFileContent).mockResolvedValue(ruleContent);
        mockClientInstance.listDirectory.mockClear();
        vi.mocked(fetchSkillFiles).mockClear();

        const second = await resolveAndFetchSources({
          logger,
          sources: [entry],
          projectRoot: testDir,
          options: { frozen: true },
        });

        expect(second.fetchedRuleCount).toBe(0);
        expect(second.failedSourceCount).toBe(0);
        expect(fetchCalls()).toEqual([]);
      },
    );
  });

  describe("concurrent prefetch", () => {
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    it("writes, resolves collisions and locks in declared order even when later sources download first", async () => {
      const { writeLockFile } = await import("./sources-lock.js");
      // repo-a answers slowest and repo-c fastest, so the downloads finish in
      // the reverse of the declared order.
      const latency: Record<string, number> = { "repo-a": 30, "repo-b": 15, "repo-c": 0 };
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, repo: string, path: string) => {
          await delay(latency[repo] ?? 0);
          if (path === "skills") {
            return [
              { name: "shared", path: "skills/shared", type: "dir" },
              { name: `${repo}-only`, path: `skills/${repo}-only`, type: "dir" },
            ];
          }
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        },
      );
      mockClientInstance.getFileContent.mockImplementation(
        async (_owner: string, repo: string, path: string) => {
          await delay(latency[repo] ?? 0);
          return `${path} from ${repo}`;
        },
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: "org/repo-a" }, { source: "org/repo-b" }, { source: "org/repo-c" }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(4);
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      expect(vi.mocked(writeFileContent).mock.calls).toEqual([
        [join(curatedDir, "shared", "SKILL.md"), "skills/shared/SKILL.md from repo-a"],
        [join(curatedDir, "repo-a-only", "SKILL.md"), "skills/repo-a-only/SKILL.md from repo-a"],
        [join(curatedDir, "repo-b-only", "SKILL.md"), "skills/repo-b-only/SKILL.md from repo-b"],
        [join(curatedDir, "repo-c-only", "SKILL.md"), "skills/repo-c-only/SKILL.md from repo-c"],
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipping duplicate skill "shared" from org/repo-b'),
      );
      const writtenLock = vi.mocked(writeLockFile).mock.calls[0]?.[0].lock;
      expect(Object.keys(writtenLock?.sources ?? {})).toEqual([
        "org/repo-a",
        "org/repo-b",
        "org/repo-c",
      ]);
      expect(Object.keys(writtenLock?.sources["org/repo-a"]?.skills ?? {}).toSorted()).toEqual([
        "repo-a-only",
        "shared",
      ]);

      // The downloads ran ahead of the writes: the last declared source was
      // fully downloaded before the first write of the first source.
      const lastRepoCDownload = Math.max(
        ...vi
          .mocked(mockClientInstance.getFileContent)
          .mock.calls.map((call: unknown[], index: number) => ({ repo: call[1], index }))
          .filter(({ repo }: { repo: unknown }) => repo === "repo-c")
          .map(
            ({ index }: { index: number }) =>
              mockClientInstance.getFileContent.mock.invocationCallOrder[index],
          ),
      );
      expect(lastRepoCDownload).toBeLessThan(
        vi.mocked(writeFileContent).mock.invocationCallOrder[0]!,
      );
      // Each file is downloaded once: the serial pass reuses the prefetched
      // answer, and the copies of `shared` that repo-b and repo-c offer are not
      // downloaded at all, since repo-a, declared first, takes that name.
      expect(mockClientInstance.getFileContent).toHaveBeenCalledTimes(4);
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
        "org",
        "repo-b",
        "skills/shared",
        expect.anything(),
        expect.anything(),
      );
    });

    it("does not hold back the listing of a source without a lock entry behind earlier sources", async () => {
      // repo-a's listing answers only once repo-b and repo-c have started
      // theirs (or after a fallback timeout, so a regression fails rather than hangs).
      const startedListings = new Set<string>();
      let releaseRepoA: () => void = () => {};
      const repoAGate = new Promise<void>((resolve) => {
        releaseRepoA = resolve;
      });
      let releasedByFallback = false;
      const fallback = setTimeout(() => {
        releasedByFallback = true;
        releaseRepoA();
      }, 500);
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, repo: string, path: string) => {
          if (path === "skills") {
            startedListings.add(repo);
            if (startedListings.has("repo-b") && startedListings.has("repo-c")) {
              releaseRepoA();
            }
            if (repo === "repo-a") {
              await repoAGate;
            }
            return [{ name: `${repo}-only`, path: `skills/${repo}-only`, type: "dir" }];
          }
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        },
      );

      try {
        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source: "org/repo-a" }, { source: "org/repo-b" }, { source: "org/repo-c" }],
          projectRoot: testDir,
        });
        expect(result.failedSourceCount).toBe(0);
        expect(result.fetchedSkillCount).toBe(3);
      } finally {
        clearTimeout(fallback);
      }
      expect(releasedByFallback).toBe(false);
    });

    it("bounds how many sources and requests are in flight at once", async () => {
      const sourceCount = SOURCE_PREFETCH_CONCURRENCY_LIMIT + 3;
      const filesPerSkill = FETCH_CONCURRENCY_LIMIT + 5;
      const activeSources = new Set<string>();
      let maxActiveSources = 0;
      let requestsInFlight = 0;
      let maxRequestsInFlight = 0;
      const track = async <T>(work: () => Promise<T>): Promise<T> => {
        requestsInFlight += 1;
        maxRequestsInFlight = Math.max(maxRequestsInFlight, requestsInFlight);
        try {
          await delay(2);
          return await work();
        } finally {
          requestsInFlight -= 1;
        }
      };
      const remainingFiles = new Map<string, number>();
      mockClientInstance.getDefaultBranch.mockImplementation(
        async (_owner: string, repo: string) => {
          activeSources.add(repo);
          maxActiveSources = Math.max(maxActiveSources, activeSources.size);
          remainingFiles.set(repo, filesPerSkill);
          return track(async () => "main");
        },
      );
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, repo: string, path: string) =>
          track(async () => {
            if (path === "skills") {
              return [{ name: `skill-${repo}`, path: `skills/skill-${repo}`, type: "dir" }];
            }
            return Array.from({ length: filesPerSkill }, (_, index) => ({
              name: `file-${index}.md`,
              path: `${path}/file-${index}.md`,
              type: "file",
              size: 10,
            }));
          }),
      );
      mockClientInstance.getFileContent.mockImplementation(
        async (_owner: string, repo: string, path: string) =>
          track(async () => {
            const remaining = (remainingFiles.get(repo) ?? 0) - 1;
            remainingFiles.set(repo, remaining);
            if (remaining === 0) {
              activeSources.delete(repo);
            }
            return path;
          }),
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: Array.from({ length: sourceCount }, (_, index) => ({
          source: `org/repo-${index}`,
        })),
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(maxActiveSources).toBe(SOURCE_PREFETCH_CONCURRENCY_LIMIT);
      expect(maxRequestsInFlight).toBeLessThanOrEqual(FETCH_CONCURRENCY_LIMIT);
      expect(maxRequestsInFlight).toBeGreaterThan(1);
      expect(mockClientInstance.getFileContent).toHaveBeenCalledTimes(sourceCount * filesPerSkill);
    });

    it("keeps the source bound when one of a source's requests fails while others are still running", async () => {
      const sourceCount = SOURCE_PREFETCH_CONCURRENCY_LIMIT + 3;
      const inFlightByRepo = new Map<string, number>();
      let maxActiveSources = 0;
      const track = async <T>(repo: string, work: () => Promise<T>): Promise<T> => {
        inFlightByRepo.set(repo, (inFlightByRepo.get(repo) ?? 0) + 1);
        const active = [...inFlightByRepo.values()].filter((count) => count > 0).length;
        maxActiveSources = Math.max(maxActiveSources, active);
        try {
          return await work();
        } finally {
          inFlightByRepo.set(repo, (inFlightByRepo.get(repo) ?? 1) - 1);
        }
      };
      const { GitHubClientError } = await import("./github-client.js");
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, repo: string, path: string) =>
          track(repo, async () => {
            if (path === "skills") {
              return [
                { name: `bad-${repo}`, path: `skills/bad-${repo}`, type: "dir" },
                { name: `good-${repo}`, path: `skills/good-${repo}`, type: "dir" },
              ];
            }
            if (path.startsWith("skills/bad-")) {
              throw new GitHubClientError("Server Error", 500);
            }
            // The healthy skill is still being listed when its sibling fails.
            await delay(15);
            return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
          }),
      );
      mockClientInstance.getFileContent.mockImplementation(
        async (_owner: string, repo: string, path: string) =>
          track(repo, async () => {
            await delay(5);
            return path;
          }),
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: Array.from({ length: sourceCount }, (_, index) => ({
          source: `org/repo-${index}`,
        })),
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(sourceCount);
      expect(maxActiveSources).toBeLessThanOrEqual(SOURCE_PREFETCH_CONCURRENCY_LIMIT);
      expect(maxActiveSources).toBeGreaterThan(1);
    });

    it("does not prefetch names an earlier git source selects by name", async () => {
      const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
      vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
      vi.mocked(fetchSkillFiles).mockImplementation(async ({ skillsPath }) =>
        skillsPath === "rules"
          ? [{ relativePath: "team-rule.md", content: "# team rule from git", size: 20 }]
          : [{ relativePath: "shared/SKILL.md", content: "shared from git", size: 20 }],
      );
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return [
              { name: "shared", path: "skills/shared", type: "dir" },
              { name: "github-only", path: "skills/github-only", type: "dir" },
            ];
          }
          if (path === "rules") {
            return [
              { name: "team-rule.md", path: "rules/team-rule.md", type: "file", size: 1 },
              { name: "github-rule.md", path: "rules/github-rule.md", type: "file", size: 1 },
            ];
          }
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        },
      );
      mockClientInstance.getFileContent.mockImplementation(
        async (_owner: string, _repo: string, path: string) => `${path} from github`,
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [
          {
            source: "https://example.com/team/assets.git",
            transport: "git",
            skills: ["shared"],
            rules: ["team-rule"],
          },
          { source: "org/repo", skills: ["*"], rules: ["*"] },
        ],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(2);
      expect(result.fetchedRuleCount).toBe(2);
      // The git source, declared first, takes `shared` and `team-rule`, so the
      // GitHub source's copies are neither listed nor downloaded.
      expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
        "org",
        "repo",
        "skills/shared",
        expect.anything(),
        expect.anything(),
      );
      const downloadedPaths = vi
        .mocked(mockClientInstance.getFileContent)
        .mock.calls.map((call: unknown[]) => call[2]);
      expect(downloadedPaths.toSorted()).toEqual([
        "rules/github-rule.md",
        "skills/github-only/SKILL.md",
      ]);
      const curatedSkillsDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      expect(vi.mocked(writeFileContent)).toHaveBeenCalledWith(
        join(curatedSkillsDir, "shared", "SKILL.md"),
        "shared from git",
      );
      expect(vi.mocked(writeFileContent)).toHaveBeenCalledWith(
        join(curatedSkillsDir, "github-only", "SKILL.md"),
        "skills/github-only/SKILL.md from github",
      );
    });

    it("downloads nothing ahead of an earlier git source whose selection may take any name", async () => {
      const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
      vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
      vi.mocked(fetchSkillFiles).mockResolvedValue([
        { relativePath: "shared/SKILL.md", content: "shared from git", size: 20 },
      ]);
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return [
              { name: "shared", path: "skills/shared", type: "dir" },
              { name: "github-only", path: "skills/github-only", type: "dir" },
            ];
          }
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        },
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [
          { source: "https://example.com/team/skills.git", transport: "git" },
          { source: "org/repo" },
        ],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(2);
      // Which names the wildcard git source takes is known only once the serial
      // pass has run it, so the GitHub source's files are downloaded after that,
      // and `shared`, which the git source took, never.
      const gitFetchOrder = vi.mocked(fetchSkillFiles).mock.invocationCallOrder[0]!;
      expect(mockClientInstance.getFileContent).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.getFileContent).toHaveBeenCalledWith(
        "org",
        "repo",
        "skills/github-only/SKILL.md",
        expect.anything(),
      );
      expect(mockClientInstance.getFileContent.mock.invocationCallOrder[0]).toBeGreaterThan(
        gitFetchOrder,
      );
    });

    it("prefetches ahead of an earlier GitLab source, which takes no name", async () => {
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return [{ name: "shared", path: "skills/shared", type: "dir" }];
          }
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        },
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: "gitlab:org/repo" }, { source: "org/repo" }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(result.fetchedSkillCount).toBe(1);
      // The GitLab source fails in the serial pass without taking a name, so the
      // GitHub source's files are downloaded by the prefetch, before that failure
      // is reported.
      expect(mockClientInstance.getFileContent).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.getFileContent.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(logger.error).mock.invocationCallOrder.at(-1)!,
      );
    });

    it("reports a failed prefetch request once, through the serial pass, with its hint", async () => {
      const { GitHubClientError, logGitHubAuthHints } = await import("./github-client.js");
      const error = new GitHubClientError("Forbidden", 403);
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return [{ name: "my-skill", path: "skills/my-skill", type: "dir" }];
          }
          return [{ name: "SKILL.md", path: `${path}/SKILL.md`, type: "file", size: 10 }];
        },
      );
      mockClientInstance.getFileContent.mockRejectedValue(error);

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source: "org/repo" }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(1);
      // The prefetch made the request; the serial pass got the held rejection
      // instead of asking again.
      expect(mockClientInstance.getFileContent).toHaveBeenCalledTimes(1);
      const failures = vi
        .mocked(logger.error)
        .mock.calls.filter(([message]) => String(message).includes("Failed to fetch source"));
      expect(failures).toEqual([['Failed to fetch source "org/repo": Error: Forbidden']]);
      expect(logGitHubAuthHints).toHaveBeenCalledTimes(1);
      expect(logGitHubAuthHints).toHaveBeenCalledWith({ error, logger });
    });
  });
  describe("credentials in a source URL", () => {
    const SECRET = "s3cr3t-t0ken";
    const SHA = "a".repeat(40);

    it("fetches a git source with the URL as declared, and keeps the credentials out of the lockfile and the log", async () => {
      const source = `https://ci-user:${SECRET}@example.com/team/skills.git`;
      const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
      const { writeLockFile } = await import("./sources-lock.js");
      vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: SHA });
      vi.mocked(fetchSkillFiles).mockResolvedValue([
        { relativePath: "my-skill/SKILL.md", content: "# My Skill", size: 10 },
      ]);

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git" }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(1);
      expect(fetchSkillFiles).toHaveBeenCalledWith(expect.objectContaining({ url: source }));
      const writtenLock = vi.mocked(writeLockFile).mock.calls[0]?.[0].lock;
      expect(Object.keys(writtenLock?.sources ?? {})).toEqual(["https://example.com/team/skills"]);
      expect(JSON.stringify(writtenLock)).not.toContain(SECRET);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("from https://***@example.com/team/skills.git"),
      );
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    it("does not print the credentials a failing git command echoes", async () => {
      const source = `https://ci-user:${SECRET}@example.com/team/skills.git`;
      const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
      vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: SHA });
      vi.mocked(fetchSkillFiles).mockRejectedValue(
        new Error(
          `Command failed: git clone -- ${source} /tmp/x\nfatal: unable to access '${source}/': The requested URL returned error: 403`,
        ),
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git", rules: ["*"] }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to fetch source "https://***@example.com/team/skills.git"'),
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("unable to access 'https://***@example.com/team/skills.git/'"),
      );
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    it("locks a GitHub source under its repository, without the credentials", async () => {
      const source = `https://x-access-token:${SECRET}@github.com/org/repo`;
      const { writeLockFile } = await import("./sources-lock.js");
      mockClientInstance.resolveRefToSha.mockResolvedValue(SHA);
      mockClientInstance.listDirectory.mockImplementation(
        async (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return [{ name: "my-skill", path: "skills/my-skill", type: "dir", size: 0 }];
          }
          if (path === "skills/my-skill") {
            return [{ name: "SKILL.md", path: "skills/my-skill/SKILL.md", type: "file", size: 10 }];
          }
          return [];
        },
      );

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(1);
      const writtenLock = vi.mocked(writeLockFile).mock.calls[0]?.[0].lock;
      expect(Object.keys(writtenLock?.sources ?? {})).toEqual(["org/repo"]);
      expect(JSON.stringify(writtenLock)).not.toContain(SECRET);
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    it("does not print the credentials of a GitHub source that fails", async () => {
      const source = `https://x-access-token:${SECRET}@github.com/org/repo`;

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, skills: [] }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("https://***@github.com/org/repo"),
      );
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    it("moves a lock entry written with credentials to a clean key, even when nothing else changes", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      const lockedEntry = { requestedRef: "main", resolvedRef: SHA, skills: {} };
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: { [`https://ci-user:${SECRET}@example.com/team/skills`]: lockedEntry },
      });

      await resolveAndFetchSources({
        logger,
        sources: [],
        projectRoot: testDir,
        options: { preserveUnlistedLockEntries: true },
      });

      expect(writeLockFile).toHaveBeenCalledTimes(1);
      expect(vi.mocked(writeLockFile).mock.calls[0]?.[0].lock).toEqual({
        lockfileVersion: 1,
        sources: { "https://example.com/team/skills": lockedEntry },
      });
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });

    describe("a source that is not a URL any transport accepts", () => {
      /** Make the mocked git client validate URLs the way the real one does. */
      async function useRealGitUrlValidation(): Promise<void> {
        const actual = await vi.importActual<typeof import("./git-client.js")>("./git-client.js");
        const mocked = await import("./git-client.js");
        vi.mocked(mocked.resolveDefaultRef).mockImplementation(async (url) => {
          actual.validateGitUrl(url);
          return { ref: "main", sha: SHA };
        });
        vi.mocked(mocked.fetchSkillFiles).mockImplementation(async ({ url }) => {
          actual.validateGitUrl(url);
          return [{ relativePath: "my-skill/SKILL.md", content: "# My Skill", size: 10 }];
        });
      }

      const malformed = [
        ` https://user:${SECRET}@fake.invalid/o/r.git`,
        `\thttps://user:${SECRET}@fake.invalid/o/r.git`,
        `https:/user:${SECRET}@github.com/o/r`,
        `//user:${SECRET}@github.com/o/r`,
        `${SECRET}@github.com/o/r`,
        `user:${SECRET}@github.com/o/r`,
        `git+https://${SECRET}@fake.invalid/o/r.git`,
        // An unencoded "/", "?" or "#" in the password, and a fullwidth "@".
        `https://user:${SECRET}/x@github.com/o/r`,
        `https://user:${SECRET}?x@github.com/o/r`,
        `https://user:${SECRET}#x@github.com/o/r`,
        `https://user:${SECRET}＠github.com/o/r`,
      ];

      it.each(
        malformed.flatMap((source) => [["git", source] as const, ["github", source] as const]),
      )(
        "is refused by the %s transport without printing or locking its credentials: %j",
        async (transport, source) => {
          const { writeLockFile } = await import("./sources-lock.js");
          await useRealGitUrlValidation();

          const result = await resolveAndFetchSources({
            logger,
            sources: [{ source, transport }],
            projectRoot: testDir,
          });

          expect(result.failedSourceCount).toBe(1);
          expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining("Failed to fetch source"),
          );
          expect(getLoggedText(logger)).not.toContain(SECRET);
          expect(JSON.stringify(vi.mocked(writeLockFile).mock.calls)).not.toContain(SECRET);
        },
      );
    });

    describe("a dotted token with an unencoded slash, in front of a host nothing follows", () => {
      it.each([
        [`https://to.invalid/${SECRET}@fake.invalid`],
        [`https://to.invalid/${SECRET}@fake.invalid:8443`],
        [`https://to.invalid/${SECRET}@fake.invalid?ref=/a`],
        [`https://to.invalid/${SECRET}@fake.invalid#main`],
        [`https://${SECRET}.invalid/@fake.invalid/o/r.git`],
      ])("is kept out of a failed git install of %s", async (source) => {
        const { resolveDefaultRef } = await import("./git-client.js");
        // What git reports, with the remote as it was given.
        vi.mocked(resolveDefaultRef).mockRejectedValue(
          new Error(`fatal: unable to access '${source}/'`),
        );

        const result = await resolveAndFetchSources({
          logger,
          sources: [{ source, transport: "git" }],
          projectRoot: testDir,
        });

        expect(result.failedSourceCount).toBe(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('Failed to fetch source "https://***@fake.invalid'),
        );
        expect(getLoggedText(logger)).not.toContain(SECRET);
      });

      it.each([[`https://to.ken/${SECRET}@github.com`], [`https://${SECRET}.ken/@github.com/o/r`]])(
        "is kept out of a failed GitHub install of %s",
        async (source) => {
          const result = await resolveAndFetchSources({
            logger,
            sources: [{ source }],
            projectRoot: testDir,
          });

          expect(result.failedSourceCount).toBe(1);
          expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining('Failed to fetch source "https://***@github.com'),
          );
          expect(getLoggedText(logger)).not.toContain(SECRET);
          expect(getLoggedText(logger)).not.toContain("to.ken");
        },
      );

      it.each([
        [`https://to.invalid/${SECRET}@registry.invalid`],
        [`https://${SECRET}.invalid/@registry.invalid/npm`],
      ])("is kept out of the refusal to send a token to the npm registry %s", async (registry) => {
        const actual = await vi.importActual<typeof import("./npm-client.js")>("./npm-client.js");
        const { resolveNpmToken } = await import("./npm-client.js");
        vi.mocked(resolveNpmToken).mockImplementation(actual.resolveNpmToken);
        vi.stubEnv("ACME_NPM_TOKEN", "made-up-registry-token");

        const result = await resolveAndFetchSources({
          logger,
          sources: [
            {
              source: "@acme/skills",
              transport: "npm",
              registry,
              tokenEnv: "ACME_NPM_TOKEN",
            },
          ],
          projectRoot: testDir,
        });

        expect(result.failedSourceCount).toBe(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining("to registry https://***@registry.invalid"),
        );
        expect(getLoggedText(logger)).not.toContain(SECRET);
      });
    });

    it("rewrites the keys of every declaration when only one source is installed, as add does", async () => {
      const alice = `https://alice:${SECRET}@example.com/team/skills`;
      const bob = `https://bob:${SECRET}2@example.com/team/skills`;
      const clean = "https://example.com/team/skills";
      const { readLockFile, writeLockFile, getLockedSource, resolveSourceLockKeys } =
        await import("./sources-lock.js");
      const { resolveDefaultRef, resolveRefToSha, fetchSkillFiles } =
        await import("./git-client.js");
      const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
      existsInMemory();
      const locked = (skill: string, resolvedRef: string) => ({
        requestedRef: "main",
        resolvedRef,
        skills: { [skill]: { integrity: seedCuratedSkill({ curatedDir, name: skill }) } },
        skillSelection: [skill],
        skillsPath: "skills",
      });
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [alice]: locked("skill-a", "a".repeat(40)),
          [bob]: locked("skill-b", "b".repeat(40)),
        },
      });
      vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: SHA });
      vi.mocked(fetchSkillFiles).mockResolvedValue([
        { relativePath: "new-skill/SKILL.md", content: "# New Skill", size: 11 },
      ]);
      const added = {
        source: "https://example.com/other/repo",
        transport: "git" as const,
        skills: ["new-skill"],
      };
      const declared = [
        { source: alice, transport: "git" as const, skills: ["skill-a"] },
        { source: bob, transport: "git" as const, skills: ["skill-b"] },
        added,
      ];

      // What `rulesync add` runs: the added source alone, the rest kept.
      await resolveAndFetchSources({
        logger,
        sources: [added],
        projectRoot: testDir,
        options: {
          updateSources: true,
          preserveUnlistedLockEntries: true,
          declaredSources: declared,
        },
      });

      expect(writeLockFile).toHaveBeenCalledTimes(1);
      const writtenLock = vi.mocked(writeLockFile).mock.calls[0]![0].lock;
      expect(Object.keys(writtenLock.sources).toSorted()).toEqual([
        "https://example.com/other/repo",
        clean,
        `${clean}#entry=2`,
      ]);
      const lockKeys = resolveSourceLockKeys(declared);
      expect(getLockedSource(writtenLock, lockKeys[0] ?? "")?.resolvedRef).toBe("a".repeat(40));
      expect(getLockedSource(writtenLock, lockKeys[1] ?? "")?.resolvedRef).toBe("b".repeat(40));
      expect(JSON.stringify(writtenLock)).not.toContain(SECRET);
      expect(JSON.stringify(writtenLock)).not.toContain("stale=");

      // The install that follows finds everything in place.
      vi.mocked(readLockFile).mockResolvedValue(writtenLock);
      vi.mocked(resolveDefaultRef).mockClear();
      vi.mocked(fetchSkillFiles).mockClear();
      writtenFiles.set(join(curatedDir, "new-skill", "SKILL.md"), "# New Skill");
      const result = await resolveAndFetchSources({
        logger,
        sources: declared,
        projectRoot: testDir,
      });

      expect(result).toMatchObject({ failedSourceCount: 0, fetchedSkillCount: 0 });
      expect(writeLockFile).toHaveBeenCalledTimes(1);
      expect(resolveDefaultRef).not.toHaveBeenCalled();
      expect(resolveRefToSha).not.toHaveBeenCalled();
      expect(fetchSkillFiles).not.toHaveBeenCalled();
    });

    it("hides a token in the query string from the log, and keeps the query in the lock key", async () => {
      const source = `https://fake.invalid/o/r.git?access_token=${SECRET}`;
      const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
      const { writeLockFile } = await import("./sources-lock.js");
      vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: SHA });
      vi.mocked(fetchSkillFiles).mockResolvedValue([
        { relativePath: "my-skill/SKILL.md", content: "# My Skill", size: 10 },
      ]);

      const result = await resolveAndFetchSources({
        logger,
        sources: [{ source, transport: "git" }],
        projectRoot: testDir,
      });

      expect(result.failedSourceCount).toBe(0);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("from https://fake.invalid/o/r.git?…"),
      );
      expect(getLoggedText(logger)).not.toContain(SECRET);
      // The key names the source as declared, query string included: only user
      // information is taken out of it.
      const writtenLock = vi.mocked(writeLockFile).mock.calls[0]?.[0].lock;
      expect(Object.keys(writtenLock?.sources ?? {})).toEqual([source]);
    });

    describe("several declarations of one repository in a lockfile written with credentials", () => {
      const ALICE = `https://alice:${SECRET}@example.com/team/skills`;
      const BOB = `https://bob:${SECRET}2@example.com/team/skills`;
      const CLEAN = "https://example.com/team/skills";
      const declarations = {
        alice: { source: ALICE, skill: "skill-a", sha: "a".repeat(40), ref: "v1", path: "a" },
        bob: { source: BOB, skill: "skill-b", sha: "b".repeat(40), ref: "v2", path: "b" },
        clean: { source: CLEAN, skill: "skill-c", sha: "c".repeat(40), ref: "v3", path: "c" },
      };
      type DeclarationName = keyof typeof declarations;
      const variants = ["no ref or path", "a ref each", "a path each"] as const;
      type Variant = (typeof variants)[number];

      function declare(name: DeclarationName, variant: Variant) {
        const { source, skill, ref, path } = declarations[name];
        return {
          source,
          transport: "git" as const,
          ...(variant === "a ref each" && { ref }),
          ...(variant === "a path each" && { path }),
          skills: [skill],
        };
      }

      /**
       * The lockfile the version before this one wrote for the declarations:
       * it kept the credentials in the key, so each of these URLs was a
       * repository of its own, under its bare key.
       */
      function lockWrittenWithCredentials(names: readonly DeclarationName[], variant: Variant) {
        const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
        return {
          lockfileVersion: 1,
          sources: Object.fromEntries(
            names.map((name) => {
              const { source, skill, sha, ref, path } = declarations[name];
              return [
                source,
                {
                  requestedRef: variant === "a ref each" ? ref : "main",
                  resolvedRef: sha,
                  skills: {
                    [skill]: { integrity: seedCuratedSkill({ curatedDir, name: skill }) },
                  },
                  skillSelection: [skill],
                  skillsPath: variant === "a path each" ? path : "skills",
                },
              ];
            }),
          ),
        };
      }

      // Every order of every two and of all three declarations.
      const orders: DeclarationName[][] = [
        ["alice", "bob"],
        ["bob", "alice"],
        ["alice", "clean"],
        ["clean", "alice"],
        ["alice", "bob", "clean"],
        ["alice", "clean", "bob"],
        ["bob", "alice", "clean"],
        ["bob", "clean", "alice"],
        ["clean", "alice", "bob"],
        ["clean", "bob", "alice"],
      ];

      it.each(
        orders.flatMap((order) =>
          variants.map((variant) => ({ order, variant, name: `${order.join(", ")} (${variant})` })),
        ),
      )("keeps every entry at its commit and ref: $name", async ({ order, variant }) => {
        const { readLockFile, writeLockFile, getLockedSource, resolveSourceLockKeys } =
          await import("./sources-lock.js");
        const { resolveDefaultRef, resolveRefToSha, fetchSkillFiles } =
          await import("./git-client.js");
        existsInMemory();
        vi.mocked(readLockFile).mockResolvedValue(lockWrittenWithCredentials(order, variant));
        const sources = order.map((name) => declare(name, variant));

        // A frozen install finds every entry, and writes nothing.
        const frozen = await resolveAndFetchSources({
          logger,
          sources,
          projectRoot: testDir,
          options: { frozen: true },
        });
        expect(frozen).toMatchObject({ failedSourceCount: 0, fetchedSkillCount: 0 });
        expect(writeLockFile).not.toHaveBeenCalled();

        // A plain install rewrites the keys and nothing else.
        const plain = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
        expect(plain).toMatchObject({ failedSourceCount: 0, fetchedSkillCount: 0 });
        expect(writeLockFile).toHaveBeenCalledTimes(1);
        const writtenLock = vi.mocked(writeLockFile).mock.calls[0]![0].lock;
        expect(Object.keys(writtenLock.sources)).toHaveLength(order.length);
        const lockKeys = resolveSourceLockKeys(sources);
        for (const [index, name] of order.entries()) {
          const { sha, ref, skill } = declarations[name];
          expect(getLockedSource(writtenLock, lockKeys[index] ?? "")).toMatchObject({
            requestedRef: variant === "a ref each" ? ref : "main",
            resolvedRef: sha,
            skillSelection: [skill],
          });
        }
        expect(JSON.stringify(writtenLock)).not.toContain(SECRET);

        // The lockfile is settled: a second install writes nothing.
        vi.mocked(readLockFile).mockResolvedValue(writtenLock);
        await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
        expect(writeLockFile).toHaveBeenCalledTimes(1);

        // Nothing was resolved, fetched or removed at any point.
        expect(resolveDefaultRef).not.toHaveBeenCalled();
        expect(resolveRefToSha).not.toHaveBeenCalled();
        expect(fetchSkillFiles).not.toHaveBeenCalled();
        expect(removeDirectory).not.toHaveBeenCalled();
        expect(getLoggedText(logger)).not.toContain(SECRET);
      });

      it.each([
        { declared: ["bob"], removed: "alice", stored: ["alice", "bob"] },
        { declared: ["alice", "clean"], removed: "bob", stored: ["alice", "bob", "clean"] },
        { declared: ["alice"], removed: "clean", stored: ["alice", "clean"] },
      ] as const)(
        "removes the curated output of the removed declaration $removed, leaving $declared",
        async ({ declared, removed, stored }) => {
          const { readLockFile, writeLockFile } = await import("./sources-lock.js");
          const { resolveDefaultRef, resolveRefToSha } = await import("./git-client.js");
          existsInMemory();
          vi.mocked(readLockFile).mockResolvedValue(
            lockWrittenWithCredentials(stored, "a path each"),
          );
          const sources = declared.map((name) => declare(name, "a path each"));

          const result = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });

          expect(result).toMatchObject({ failedSourceCount: 0, fetchedSkillCount: 0 });
          const curatedDir = join(testDir, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
          expect(removeDirectory).toHaveBeenCalledTimes(1);
          expect(removeDirectory).toHaveBeenCalledWith(
            join(curatedDir, declarations[removed].skill),
          );
          const writtenLock = vi.mocked(writeLockFile).mock.calls[0]![0].lock;
          expect(
            Object.values(writtenLock.sources)
              .map((entry) => entry.resolvedRef)
              .toSorted(),
          ).toEqual(declared.map((name) => declarations[name].sha).toSorted());
          expect(JSON.stringify(writtenLock)).not.toContain(SECRET);
          expect(JSON.stringify(writtenLock)).not.toContain("stale=");
          expect(resolveDefaultRef).not.toHaveBeenCalled();
          expect(resolveRefToSha).not.toHaveBeenCalled();
          expect(getLoggedText(logger)).not.toContain(SECRET);
        },
      );
    });

    it("warns that a frozen install leaves the credentials in the lockfile", async () => {
      const { readLockFile, writeLockFile } = await import("./sources-lock.js");
      vi.mocked(readLockFile).mockResolvedValue({
        lockfileVersion: 1,
        sources: {
          [`https://ci-user:${SECRET}@example.com/team/skills`]: {
            requestedRef: "main",
            resolvedRef: SHA,
            skills: {},
          },
        },
      });

      await resolveAndFetchSources({
        logger,
        sources: [],
        projectRoot: testDir,
        options: { frozen: true },
      });

      expect(writeLockFile).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("has credentials in a source key"),
      );
      expect(getLoggedText(logger)).not.toContain(SECRET);
    });
  });
});

describe("resolveAndFetchSources commands and subagents", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const commandContent = "---\ndescription: Review\ntargets: ['*']\n---\nReview the diff.";
  const subagentContent = "---\nname: planner\ndescription: Plan\ntargets: ['*']\n---\nPlan.";

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    mockClientInstance = {
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
      resolveRefToSha: vi.fn().mockResolvedValue("a".repeat(40)),
      listDirectory: vi.fn().mockResolvedValue([]),
      getFileContent: vi.fn().mockResolvedValue("file content"),
      listExecutablePaths: vi
        .fn()
        .mockResolvedValue({ paths: new Set(), symlinkPaths: new Set(), truncated: false }),
      compareCommits: vi.fn().mockResolvedValue("identical"),
    };
    vi.mocked(directoryExists).mockResolvedValue(false);
    vi.mocked(fileExists).mockImplementation(async (path: string) => writtenFiles.has(path));
    vi.mocked(listSubdirectoryNames).mockResolvedValue([]);
    writtenFiles.clear();
    vi.mocked(readFileBuffer).mockImplementation(async (path) =>
      Buffer.from(writtenFiles.get(path) ?? ""),
    );
    vi.mocked(writeFileBuffer).mockImplementation(async (path, content) => {
      writtenFiles.set(path, content);
    });
    vi.mocked(readFileContent).mockImplementation(
      async (path: string) => writtenFiles.get(path)?.toString() ?? "",
    );
    const actualFile = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
    vi.mocked(listFilePathsRecursively).mockImplementation(async (dirPath, options) => {
      const inMemory = [...writtenFiles.keys()]
        .filter((path) => path.startsWith(`${dirPath}${sep}`))
        .map((path) => relative(dirPath, path));
      const onDisk = await actualFile.listFilePathsRecursively(dirPath, options);
      return [...new Set([...onDisk, ...inMemory])].toSorted();
    });
    vi.mocked(removeDirectory).mockResolvedValue(undefined);
    vi.mocked(removeFile).mockImplementation(async (path: string) => {
      writtenFiles.delete(path);
    });
    vi.mocked(writeFileContent).mockImplementation(async (path: string, content: string) => {
      writtenFiles.set(path, content);
    });
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
  });

  function mockGithubTree(tree: Record<string, string[]>): void {
    mockClientInstance.listDirectory.mockImplementation(
      async (_owner: string, _repo: string, path: string) =>
        (tree[path] ?? []).map((name) => ({
          name,
          path: `${path}/${name}`,
          type: "file",
          size: 1,
        })),
    );
    mockClientInstance.getFileContent.mockImplementation(
      async (_owner: string, _repo: string, path: string) =>
        path.includes("agents") ? subagentContent : commandContent,
    );
  }

  async function lastWrittenLock() {
    const { writeLockFile } = await import("./sources-lock.js");
    return vi.mocked(writeLockFile).mock.calls.at(-1)?.[0].lock;
  }

  it("should install selected commands and subagents from a GitHub source at one SHA", async () => {
    mockGithubTree({
      "exports/commands": ["review.md", "deploy.md"],
      "exports/agents": ["planner.md"],
    });

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "org/repo",
          commands: ["review"],
          commandsPath: "exports/commands",
          subagents: ["*"],
          subagentsPath: "exports/agents",
        },
      ],
      projectRoot: testDir,
      options: { updateSources: true },
    });

    expect(result).toMatchObject({
      fetchedSkillCount: 0,
      fetchedRuleCount: 0,
      fetchedCommandCount: 1,
      fetchedSubagentCount: 1,
      failedSourceCount: 0,
    });
    // No skills are taken from a source that declares only other features.
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
      "org",
      "repo",
      "skills",
      expect.any(String),
    );
    expect(mockClientInstance.resolveRefToSha).toHaveBeenCalledTimes(1);
    expect(
      writtenFiles.get(join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "review.md")),
    ).toBe(commandContent);
    expect(
      writtenFiles.has(join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "deploy.md")),
    ).toBe(false);
    expect(
      writtenFiles.get(join(testDir, RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md")),
    ).toBe(subagentContent);
    expect((await lastWrittenLock())?.sources["org/repo"]).toMatchObject({
      resolvedRef: "a".repeat(40),
      commands: { review: { integrity: computeRuleIntegrity(commandContent) } },
      commandSelection: ["review"],
      commandsPath: "exports/commands",
      resolvedCommandNames: ["review"],
      subagents: { planner: { integrity: computeRuleIntegrity(subagentContent) } },
      subagentSelection: ["*"],
      subagentsPath: "exports/agents",
      resolvedSubagentNames: ["planner"],
    });
  });

  it("should reuse the locked commands without fetching them again", async () => {
    mockGithubTree({ commands: ["review.md"] });
    const sources = [{ source: "org/repo", commands: ["review"] }];
    await resolveAndFetchSources({ logger, sources, projectRoot: testDir });
    const lock = await lastWrittenLock();
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValueOnce(lock ?? { lockfileVersion: 1, sources: {} });
    mockClientInstance.getFileContent.mockClear();

    const result = await resolveAndFetchSources({ logger, sources, projectRoot: testDir });

    expect(result.fetchedCommandCount).toBe(0);
    expect(result.failedSourceCount).toBe(0);
    expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
  });

  it("should let a local command take precedence over a fetched one", async () => {
    const commandsDir = join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
    await mkdir(commandsDir, { recursive: true });
    await writeFile(join(commandsDir, "review.md"), commandContent, "utf8");
    mockGithubTree({ commands: ["review.md"] });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", commands: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedCommandCount).toBe(0);
    expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining("local command takes precedence"),
    );
  });

  it("should never write a remote command whose name escapes the curated directory", async () => {
    mockClientInstance.listDirectory.mockResolvedValue([
      { name: "..md", path: "commands/..md", type: "file", size: 1 },
      { name: "review.md", path: "commands/review.md", type: "file", size: 1 },
    ]);
    mockClientInstance.getFileContent.mockResolvedValue(commandContent);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", commands: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedCommandCount).toBe(1);
    const curatedDir = join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH);
    for (const path of writtenFiles.keys()) {
      if (path.endsWith(".md")) {
        expect(path.startsWith(`${curatedDir}${sep}`)).toBe(true);
      }
    }
  });

  it("should neither read, remove nor restore a hand-edited locked name outside the curated directory", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const outside = join(testDir, "outside.md");
    writtenFiles.set(outside, "keep me");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "a".repeat(40),
          skills: {},
          commands: { "../../outside": { integrity: computeRuleIntegrity("keep me") } },
          commandSelection: ["*"],
          commandsPath: "commands",
          resolvedCommandNames: ["../../outside"],
        },
      },
    });
    mockGithubTree({ commands: ["review.md"] });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", commands: ["*"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedCommandCount).toBe(1);
    expect(removeFile).not.toHaveBeenCalledWith(outside);
    expect(writtenFiles.get(outside)).toBe("keep me");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("resolved path is outside the curated directory"),
    );
  });

  it("should install commands through the git transport", async () => {
    const { resolveDefaultRef, fetchSkillFiles } = await import("./git-client.js");
    vi.mocked(resolveDefaultRef).mockResolvedValue({ ref: "main", sha: "a".repeat(40) });
    vi.mocked(fetchSkillFiles).mockResolvedValue([
      { relativePath: "review.md", content: commandContent, size: 50 },
      { relativePath: join("nested", "deep.md"), content: commandContent, size: 50 },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [
        {
          source: "https://example.com/team/shared.git",
          transport: "git",
          commands: ["*"],
          commandsPath: "exports/commands",
        },
      ],
      projectRoot: testDir,
    });

    expect(result.fetchedCommandCount).toBe(1);
    expect(fetchSkillFiles).toHaveBeenCalledWith(
      expect.objectContaining({ skillsPath: "exports/commands" }),
    );
    expect(
      writtenFiles.get(join(testDir, RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "review.md")),
    ).toBe(commandContent);
  });

  it("should install subagents through the npm transport", async () => {
    const {
      fetchPackument,
      fetchTarball,
      getPackumentVersionDist,
      resolveNpmToken,
      resolvePackumentVersion,
    } = await import("./npm-client.js");
    const { extractPackageTarball } = await import("./npm-tar.js");
    const { writeNpmLockFile } = await import("./npm-sources-lock.js");
    vi.mocked(resolveNpmToken).mockReturnValue(undefined);
    vi.mocked(fetchPackument).mockResolvedValue({});
    vi.mocked(resolvePackumentVersion).mockReturnValue("1.0.0");
    vi.mocked(getPackumentVersionDist).mockReturnValue({
      tarball: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
      integrity: "sha512-example",
    });
    vi.mocked(fetchTarball).mockResolvedValue(Buffer.from("tarball"));
    vi.mocked(extractPackageTarball).mockReturnValue([
      { relativePath: "subagents/planner.md", content: Buffer.from(subagentContent) },
    ]);

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "example", transport: "npm", subagents: ["planner"] }],
      projectRoot: testDir,
    });

    expect(result.fetchedSubagentCount).toBe(1);
    expect(result.fetchedSkillCount).toBe(0);
    expect(
      writtenFiles.get(join(testDir, RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md")),
    ).toBe(subagentContent);
    expect(
      vi.mocked(writeNpmLockFile).mock.calls.at(-1)?.[0].lock.sources["example"],
    ).toMatchObject({
      subagents: { planner: { integrity: computeRuleIntegrity(subagentContent) } },
      subagentSelection: ["planner"],
      subagentsPath: "subagents",
      resolvedSubagentNames: ["planner"],
    });
  });

  it("should fail a frozen install whose lockfile does not cover the declared commands", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: { "org/repo": { resolvedRef: "a".repeat(40), skills: {} } },
    });

    await expect(
      resolveAndFetchSources({
        logger,
        sources: [{ source: "org/repo", commands: ["review"] }],
        projectRoot: testDir,
        options: { frozen: true },
      }),
    ).rejects.toThrow("Frozen install failed");
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
  });

  it("should remove the curated subagents of a source that no longer declares them", async () => {
    const { readLockFile } = await import("./sources-lock.js");
    const curatedPath = join(testDir, RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md");
    writtenFiles.set(curatedPath, subagentContent);
    vi.mocked(readLockFile).mockResolvedValue({
      lockfileVersion: 1,
      sources: {
        "org/repo": {
          resolvedRef: "a".repeat(40),
          skills: {},
          subagents: { planner: { integrity: computeRuleIntegrity(subagentContent) } },
          subagentSelection: ["planner"],
          subagentsPath: "subagents",
          resolvedSubagentNames: ["planner"],
        },
      },
    });
    mockGithubTree({ commands: ["review.md"] });

    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", commands: ["review"] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(0);
    expect(writtenFiles.has(curatedPath)).toBe(false);
    const locked = (await lastWrittenLock())?.sources["org/repo"];
    expect(locked?.subagents).toBeUndefined();
    expect(locked?.commandSelection).toEqual(["review"]);
  });

  it("should point to omitting `commands` when a source sets an empty commands list", async () => {
    const result = await resolveAndFetchSources({
      logger,
      sources: [{ source: "org/repo", commands: [] }],
      projectRoot: testDir,
    });

    expect(result.failedSourceCount).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to fetch source "org/repo": Error: `commands` is an empty list for org/repo. To take no commands from this source, omit `commands` and list the skills you want in `skills`.',
    );
  });
});
