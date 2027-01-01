import { chmod, link, lstat, readdir, stat, symlink } from "node:fs/promises";
import { join, posix } from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { RulesyncHooks } from "../features/hooks/rulesync-hooks.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  directoryExists,
  ensureDir,
  fileExists,
  readFileContent,
  writeFileContent,
} from "../utils/file.js";
import { fetchFiles, formatFetchSummary } from "./fetch.js";
import { parseSource } from "./source-parser.js";

const logger = createMockLogger();

let mockClientInstance: any;

const { promptSkillSelectionMock, isInteractiveTerminalMock } = vi.hoisted(() => ({
  promptSkillSelectionMock: vi.fn(),
  isInteractiveTerminalMock: vi.fn(),
}));

vi.mock("./skill-prompt.js", () => ({
  promptSkillSelection: promptSkillSelectionMock,
  isInteractiveTerminal: isInteractiveTerminalMock,
}));

const { directoryExistsMock } = vi.hoisted(() => ({
  directoryExistsMock: vi.fn(),
}));

// Only `directoryExists` is stood in for, and only so a test can answer the one
// question the filesystem under CI cannot: whether `skills/Deploy` resolves to
// the `skills/deploy` that is already there. macOS and Windows say yes and
// Linux says no, so the folding branch of `localSkillNamesToCompare` would
// otherwise never run in this suite. Every other export stays the real one, and
// the stand-in calls the real implementation unless a test says otherwise.
vi.mock("../utils/file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/file.js")>();
  return { ...actual, directoryExists: directoryExistsMock };
});

// Windows gives files ids of 64 bits, often next to each other. Set, this numbers
// the files that way; read as a number rather than a bigint, an id is rounded.
const fileIds = vi.hoisted(() => ({ current: undefined as Map<string, bigint> | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const withWindowsIds =
    (read: (path: string, options?: object) => Promise<any>) =>
    async (path: string, options?: { bigint?: boolean }) => {
      const stats = await read(path, options);
      if (fileIds.current === undefined) return stats;
      const key = String(stats.ino);
      const id = fileIds.current.get(key) ?? 2n ** 60n + BigInt(fileIds.current.size);
      fileIds.current.set(key, id);
      return Object.create(stats, { ino: { value: options?.bigint ? id : Number(id) } });
    };
  return {
    ...actual,
    lstat: withWindowsIds(actual.lstat as any),
    stat: withWindowsIds(actual.stat as any),
  };
});

const realDirectoryExists = (
  await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js")
).directoryExists;

directoryExistsMock.mockImplementation(realDirectoryExists);

/**
 * Makes `directoryExists` answer `folds` for `path` and the truth for
 * everything else, so that a test can put the fetch on a filesystem that folds
 * a spelling onto a directory it already holds — or on one that does not.
 *
 * Both directions are pinned rather than only the folding one, because the
 * volume the suite runs on is not known to be either: a case-sensitive checkout
 * and a case-insensitive one both happen, and a test that read the real answer
 * would assert something different on each.
 */
function mockCaseFoldedLookup(params: { path: string; folds: boolean }): void {
  const { path, folds } = params;
  directoryExistsMock.mockImplementation(async (candidate: string) =>
    candidate === path ? folds : realDirectoryExists(candidate),
  );
  onTestFinished(() => {
    directoryExistsMock.mockImplementation(realDirectoryExists);
  });
}

vi.mock("./github-client.js", () => ({
  GitHubClient: class MockGitHubClient {
    static resolveToken = vi.fn();

    validateRepository(...args: any[]) {
      return mockClientInstance.validateRepository(...args);
    }
    getDefaultBranch(...args: any[]) {
      return mockClientInstance.getDefaultBranch(...args);
    }
    listDirectory(...args: any[]) {
      return mockClientInstance.listDirectory(...args);
    }
    async getFileBuffer({ owner, repo, file, ref }: any) {
      return Buffer.from(await mockClientInstance.getFileContent(owner, repo, file.path, ref));
    }
    getFileContent(...args: any[]) {
      return mockClientInstance.getFileContent(...args);
    }
    listExecutablePaths(...args: any[]) {
      return mockClientInstance.listExecutablePaths(...args);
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
  GitHubFileTooLargeError: class GitHubFileTooLargeError extends Error {},
}));

function mockMixedFeatureRepository(): { rulePath: string; skillPath: string } {
  const rulePath = posix.join("rules", "overview.md");
  const skillDirPath = posix.join("skills", "test-skill");
  const skillPath = posix.join(skillDirPath, "SKILL.md");

  mockClientInstance.listDirectory.mockImplementation(
    (owner: string, repo: string, path: string) => {
      if (path === "rules") {
        return Promise.resolve([
          {
            name: "overview.md",
            path: rulePath,
            type: "file",
            sha: "abc",
            size: 1,
            download_url: "https://example.com",
          },
        ]);
      }
      if (path === "skills") {
        return Promise.resolve([
          {
            name: "test-skill",
            path: skillDirPath,
            type: "dir",
            sha: "def",
            size: 0,
            download_url: null,
          },
        ]);
      }
      if (path === skillDirPath) {
        return Promise.resolve([
          {
            name: "SKILL.md",
            path: skillPath,
            type: "file",
            sha: "ghi",
            size: 1,
            download_url: "https://example.com",
          },
        ]);
      }
      const error = new Error("Not found");
      Object.assign(error, { statusCode: 404 });
      return Promise.reject(error);
    },
  );

  return { rulePath, skillPath };
}

describe("parseSource", () => {
  describe("GitHub URL parsing", () => {
    it("should parse basic GitHub URL", () => {
      const result = parseSource("https://github.com/owner/repo");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse GitHub URL with /tree/branch", () => {
      const result = parseSource("https://github.com/owner/repo/tree/main");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: undefined,
      });
    });

    it("should parse GitHub URL with /tree/branch/path", () => {
      const result = parseSource("https://github.com/owner/repo/tree/develop/packages/frontend");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "develop",
        path: "packages/frontend",
      });
    });

    it("should parse GitHub URL with /blob/branch/path", () => {
      const result = parseSource("https://github.com/owner/repo/blob/main/src/index.ts");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: "src/index.ts",
      });
    });

    it("should strip .git suffix from repo name", () => {
      const result = parseSource("https://github.com/owner/repo.git");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse www.github.com URL", () => {
      const result = parseSource("https://www.github.com/owner/repo");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should throw error for invalid GitHub URL", () => {
      expect(() => parseSource("https://github.com/owner")).toThrow(/Invalid github URL/);
    });
  });

  describe("GitLab URL parsing", () => {
    it("should parse basic GitLab URL", () => {
      const result = parseSource("https://gitlab.com/owner/repo");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse GitLab URL with /tree/branch", () => {
      const result = parseSource("https://gitlab.com/owner/repo/tree/main");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: undefined,
      });
    });

    it("should parse www.gitlab.com URL", () => {
      const result = parseSource("https://www.gitlab.com/owner/repo");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
      });
    });
  });

  describe("prefix format parsing", () => {
    it("should parse github:owner/repo", () => {
      const result = parseSource("github:owner/repo");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse gitlab:owner/repo", () => {
      const result = parseSource("gitlab:owner/repo");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse github:owner/repo@ref", () => {
      const result = parseSource("github:owner/repo@v1.0.0");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "v1.0.0",
      });
    });

    it("should parse gitlab:owner/repo:path", () => {
      const result = parseSource("gitlab:owner/repo:subdir");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
        path: "subdir",
      });
    });

    it("should parse github:owner/repo@ref:path", () => {
      const result = parseSource("github:owner/repo@main:packages/frontend");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: "packages/frontend",
      });
    });
  });

  describe("shorthand parsing", () => {
    it("should parse basic owner/repo (defaults to github)", () => {
      const result = parseSource("owner/repo");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse owner/repo@ref", () => {
      const result = parseSource("owner/repo@main");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
      });
    });

    it("should parse owner/repo:path", () => {
      const result = parseSource("owner/repo:packages/frontend");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        path: "packages/frontend",
      });
    });

    it("should parse owner/repo@ref:path", () => {
      const result = parseSource("owner/repo@v1.0.0:packages/frontend");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "v1.0.0",
        path: "packages/frontend",
      });
    });

    it("should throw error for invalid shorthand", () => {
      expect(() => parseSource("invalid")).toThrow(/Invalid source/);
    });

    it("should throw error for empty owner or repo", () => {
      expect(() => parseSource("/repo")).toThrow(/Invalid source/);
      expect(() => parseSource("owner/")).toThrow(/Invalid source/);
    });

    it("should throw error for empty ref after @", () => {
      expect(() => parseSource("owner/repo@")).toThrow(/Ref cannot be empty/);
    });

    it("should throw error for empty path after :", () => {
      expect(() => parseSource("owner/repo:")).toThrow(/Path cannot be empty/);
    });
  });

  describe("unknown provider handling", () => {
    it("should throw error for unknown URL host", () => {
      expect(() => parseSource("https://bitbucket.org/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
    });

    it("should reject subdomain spoofing attempts for GitHub", () => {
      expect(() => parseSource("https://phishing.github.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
      expect(() => parseSource("https://evil.github.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
    });

    it("should reject subdomain spoofing attempts for GitLab", () => {
      expect(() => parseSource("https://phishing.gitlab.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
      expect(() => parseSource("https://evil.gitlab.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
    });

    it("should reject suffix spoofing attempts", () => {
      expect(() => parseSource("https://notgithub.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
      expect(() => parseSource("https://notgitlab.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
    });
  });
});

describe("fetchFiles", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);

    mockClientInstance = {
      validateRepository: vi.fn().mockResolvedValue(true),
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
      listDirectory: vi.fn(),
      getFileContent: vi.fn(),
      listExecutablePaths: vi.fn().mockResolvedValue({ paths: new Set(), truncated: false }),
    };
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
  });

  it("should throw error for GitLab provider", async () => {
    await expect(
      fetchFiles({ logger, source: "gitlab:owner/repo", outputRoot: testDir }),
    ).rejects.toThrow("GitLab is not yet supported");
  });

  it("should fetch files from feature directories directly", async () => {
    // Mock directory listing at root level
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        if (path === "skills") {
          return Promise.resolve([
            {
              name: "test-skill",
              path: "skills/test-skill",
              type: "dir",
              sha: "def",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === "skills/test-skill") {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: "skills/test-skill/SKILL.md",
              type: "file",
              sha: "ghi",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        if (path === ".") {
          return Promise.resolve([
            {
              name: "mcp.json",
              path: "mcp.json",
              type: "file",
              sha: "jkl",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        // Return 404 for other paths
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules/overview.md") {
          return Promise.resolve("# Overview\n\nTest content");
        }
        if (path === "skills/test-skill/SKILL.md") {
          return Promise.resolve("# Skill\n\nTest skill");
        }
        if (path === "mcp.json") {
          return Promise.resolve('{"mcpServers": {}}');
        }
        return Promise.resolve("");
      },
    );

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules", "skills", "mcp"] },
      outputRoot: testDir,
    });

    expect(summary.source).toBe("owner/repo");
    expect(summary.ref).toBe("main");
    expect(summary.created).toBe(3);
    expect(summary.files).toHaveLength(3);

    // Verify files were written to .rulesync (default output)
    const overviewPath = join(testDir, ".rulesync", "rules", "overview.md");
    const skillPath = join(testDir, ".rulesync", "skills", "test-skill", "SKILL.md");
    const mcpPath = join(testDir, ".rulesync", "mcp.json");

    expect(await fileExists(overviewPath)).toBe(true);
    expect(await fileExists(skillPath)).toBe(true);
    expect(await fileExists(mcpPath)).toBe(true);

    const overviewContent = await readFileContent(overviewPath);
    expect(overviewContent).toBe("# Overview\n\nTest content");
  });

  it("should filter files by features", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        if (path === "commands") {
          return Promise.resolve([
            {
              name: "test.md",
              path: "commands/test.md",
              type: "file",
              sha: "def",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        // Return 404 for other paths
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("content");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules"] },
      outputRoot: testDir,
    });

    expect(summary.files).toHaveLength(1);
    expect(summary.files[0]?.relativePath).toBe("rules/overview.md");
  });

  it("should fetch rules using decoded URL ref and directory names", async () => {
    const remotePath = "shared rules/rules/overview.md";
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string, ref: string) => {
        if (path === "shared rules/rules" && ref === "feature/rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: remotePath,
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("# Shared rules");

    const summary = await fetchFiles({
      logger,
      source: "https://github.com/owner/repo/tree/feature%2Frules/shared%20rules",
      options: { features: ["rules"] },
      outputRoot: testDir,
    });

    expect(summary.files).toEqual([{ relativePath: "rules/overview.md", status: "created" }]);
    expect(mockClientInstance.getFileContent).toHaveBeenCalledWith(
      "owner",
      "repo",
      remotePath,
      "feature/rules",
    );
    expect(await readFileContent(join(testDir, ".rulesync", "rules", "overview.md"))).toBe(
      "# Shared rules",
    );
  });

  it("should fetch only skills when features are omitted", async () => {
    const { skillPath } = mockMixedFeatureRepository();
    mockClientInstance.getFileContent.mockResolvedValue("# Skill\n\nTest skill");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      outputRoot: testDir,
    });

    expect(summary.files).toEqual([{ relativePath: skillPath, status: "created" }]);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalledWith(
      "owner",
      "repo",
      "rules",
      "main",
    );
  });

  it("should fetch all features when the wildcard is explicit", async () => {
    const { rulePath, skillPath } = mockMixedFeatureRepository();
    mockClientInstance.getFileContent.mockResolvedValue("content");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["*"] },
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath)).toEqual([rulePath, skillPath]);
  });

  it("should fetch no features when an empty array is explicit", async () => {
    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: [] },
      outputRoot: testDir,
    });

    expect(summary.files).toEqual([]);
    expect(mockClientInstance.listDirectory).not.toHaveBeenCalled();
  });

  it("should skip existing files with skip strategy", async () => {
    // Create an existing file
    await ensureDir(join(testDir, ".rulesync", "rules"));
    await writeFileContent(join(testDir, ".rulesync", "rules", "existing.md"), "existing content");

    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "existing.md",
              path: "rules/existing.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
            {
              name: "new.md",
              path: "rules/new.md",
              type: "file",
              sha: "def",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        // Return 404 for other paths
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("new content");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { conflict: "skip", features: ["rules"] },
      outputRoot: testDir,
    });

    expect(summary.created).toBe(1);
    expect(summary.skipped).toBe(1);

    // Verify existing file was not modified
    const existingContent = await readFileContent(
      join(testDir, ".rulesync", "rules", "existing.md"),
    );
    expect(existingContent).toBe("existing content");
  });

  describe("single-file features with several source names", () => {
    function mockRootFiles(names: string[]): void {
      mockClientInstance.listDirectory.mockImplementation(
        (owner: string, repo: string, path: string) => {
          if (path === ".") {
            return Promise.resolve(
              names.map((name) => ({
                name,
                path: name,
                type: "file",
                sha: name,
                size: 1,
                download_url: "https://example.com",
              })),
            );
          }
          const error = new Error("Not found");
          Object.assign(error, { statusCode: 404 });
          return Promise.reject(error);
        },
      );
      mockClientInstance.getFileContent.mockImplementation(
        (owner: string, repo: string, path: string) => Promise.resolve(`remote ${path}`),
      );
    }

    it("does not let a remote hooks.jsonc shadow a local hooks.json under --conflict skip", async () => {
      await ensureDir(join(testDir, ".rulesync"));
      await writeFileContent(join(testDir, ".rulesync", "hooks.json"), "local hooks");
      mockRootFiles(["hooks.jsonc"]);

      const summary = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { conflict: "skip", features: ["hooks"] },
        outputRoot: testDir,
      });

      expect(summary.files).toEqual([{ relativePath: "hooks.json", status: "skipped" }]);
      expect(summary.created).toBe(0);
      expect(await fileExists(join(testDir, ".rulesync", "hooks.jsonc"))).toBe(false);
      expect(await readFileContent(join(testDir, ".rulesync", "hooks.json"))).toBe("local hooks");
      expect(mockClientInstance.getFileContent).not.toHaveBeenCalled();
    });

    it("writes a remote mcp.jsonc over the local legacy mcp.json under --conflict overwrite", async () => {
      await ensureDir(join(testDir, ".rulesync"));
      await writeFileContent(join(testDir, ".rulesync", "mcp.json"), "local mcp");
      mockRootFiles(["mcp.jsonc"]);

      const summary = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["mcp"] },
        outputRoot: testDir,
      });

      expect(summary.files).toEqual([{ relativePath: "mcp.json", status: "overwritten" }]);
      expect(await fileExists(join(testDir, ".rulesync", "mcp.jsonc"))).toBe(false);
      expect(await readFileContent(join(testDir, ".rulesync", "mcp.json"))).toBe(
        "remote mcp.jsonc",
      );
    });

    it("writes a remote hooks.json over the local hooks.jsonc in effect", async () => {
      await ensureDir(join(testDir, ".rulesync"));
      await writeFileContent(join(testDir, ".rulesync", "hooks.jsonc"), "local hooks");
      mockRootFiles(["hooks.json"]);

      const summary = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["hooks"] },
        outputRoot: testDir,
      });

      expect(summary.files).toEqual([{ relativePath: "hooks.jsonc", status: "overwritten" }]);
      expect(await fileExists(join(testDir, ".rulesync", "hooks.json"))).toBe(false);
      expect(await readFileContent(join(testDir, ".rulesync", "hooks.jsonc"))).toBe(
        "remote hooks.json",
      );
    });

    it("writes onto the local .jsonc when both local spellings exist", async () => {
      await ensureDir(join(testDir, ".rulesync"));
      await writeFileContent(join(testDir, ".rulesync", "permissions.jsonc"), "local jsonc");
      await writeFileContent(join(testDir, ".rulesync", "permissions.json"), "local json");
      mockRootFiles(["permissions.json"]);

      const summary = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["permissions"] },
        outputRoot: testDir,
      });

      expect(summary.files).toEqual([{ relativePath: "permissions.jsonc", status: "overwritten" }]);
      expect(await readFileContent(join(testDir, ".rulesync", "permissions.jsonc"))).toBe(
        "remote permissions.json",
      );
      expect(await readFileContent(join(testDir, ".rulesync", "permissions.json"))).toBe(
        "local json",
      );
    });

    it("treats a deprecated local .mcp.json as the source in effect", async () => {
      await ensureDir(join(testDir, ".rulesync"));
      await writeFileContent(join(testDir, ".rulesync", ".mcp.json"), "local mcp");
      mockRootFiles(["mcp.jsonc"]);

      const skipped = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { conflict: "skip", features: ["mcp"] },
        outputRoot: testDir,
      });
      expect(skipped.files).toEqual([{ relativePath: ".mcp.json", status: "skipped" }]);
      expect(await fileExists(join(testDir, ".rulesync", "mcp.jsonc"))).toBe(false);

      const overwritten = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["mcp"] },
        outputRoot: testDir,
      });
      expect(overwritten.files).toEqual([{ relativePath: ".mcp.json", status: "overwritten" }]);
      expect(await fileExists(join(testDir, ".rulesync", "mcp.jsonc"))).toBe(false);
      expect(await readFileContent(join(testDir, ".rulesync", ".mcp.json"))).toBe(
        "remote mcp.jsonc",
      );
    });

    it("fetches only the remote candidate the loader would read", async () => {
      mockRootFiles(["permissions.json", "permissions.jsonc"]);

      const summary = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["permissions"] },
        outputRoot: testDir,
      });

      expect(summary.files).toEqual([{ relativePath: "permissions.jsonc", status: "created" }]);
      expect(await fileExists(join(testDir, ".rulesync", "permissions.json"))).toBe(false);
      expect(mockClientInstance.getFileContent).toHaveBeenCalledTimes(1);
      expect(mockClientInstance.getFileContent).toHaveBeenCalledWith(
        "owner",
        "repo",
        "permissions.jsonc",
        "main",
      );
    });
  });

  it("should overwrite existing files with overwrite strategy", async () => {
    // Create an existing file
    await ensureDir(join(testDir, ".rulesync", "rules"));
    await writeFileContent(join(testDir, ".rulesync", "rules", "existing.md"), "old content");

    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "existing.md",
              path: "rules/existing.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        // Return 404 for other paths
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("new content");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { conflict: "overwrite", features: ["rules"] },
      outputRoot: testDir,
    });

    expect(summary.overwritten).toBe(1);

    // Verify file was overwritten
    const content = await readFileContent(join(testDir, ".rulesync", "rules", "existing.md"));
    expect(content).toBe("new content");
  });

  it("should use custom output directory", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        // Return 404 for other paths
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("content");

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { output: "custom-output", features: ["rules"] },
      outputRoot: testDir,
    });

    // Verify file was written to custom directory
    const filePath = join(testDir, "custom-output", "rules", "overview.md");
    expect(await fileExists(filePath)).toBe(true);
  });

  it("should use ref from options over source", async () => {
    // Create a proper mock error with statusCode property
    class MockGitHubClientError extends Error {
      statusCode?: number;
      constructor(message: string, statusCode?: number) {
        super(message);
        this.statusCode = statusCode;
      }
    }

    mockClientInstance.listDirectory.mockImplementation(() => {
      return Promise.reject(new MockGitHubClientError("Not found", 404));
    });

    await fetchFiles({
      logger,
      source: "owner/repo@main",
      options: { ref: "develop", features: ["rules"] },
      outputRoot: testDir,
    });

    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
      "owner",
      "repo",
      "rules",
      "develop",
      expect.anything(),
    );
  });

  it("should handle repository with subdirectory path", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "packages/shared/rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "packages/shared/rules/overview.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        // Return 404 for other paths
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("content");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo:packages/shared",
      options: { features: ["rules"] },
      outputRoot: testDir,
    });

    expect(summary.created).toBe(1);
    expect(summary.files[0]?.relativePath).toBe("rules/overview.md");
  });

  it.each([
    ["POSIX style input", "owner/repo:packages/shared"],
    ["Windows style input (backslashes in subdir)", "owner/repo:packages\\shared"],
    ["mixed separators in subdir", "owner/repo:packages/shared\\nested"],
  ])("should send forward-slash paths to GitHub API (%s)", async (_label, source) => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        // Verify no backslashes in any path sent to GitHub API
        expect(path, `GitHub API path "${path}" must not contain backslashes`).not.toContain("\\");

        if (path.endsWith("/rules")) {
          return Promise.resolve([
            {
              name: "overview.md",
              path: `${path}/overview.md`,
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        if (!path.endsWith("/rules") && !path.includes(".")) {
          return Promise.resolve([
            {
              name: "mcp.json",
              path: `${path}/mcp.json`,
              type: "file",
              sha: "def",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("content");

    const summary = await fetchFiles({
      logger,
      source,
      options: { features: ["rules", "mcp"] },
      outputRoot: testDir,
    });

    expect(summary.created).toBeGreaterThanOrEqual(1);

    // Double-check: all listDirectory calls used forward-slash paths
    for (const call of mockClientInstance.listDirectory.mock.calls) {
      const apiPath = call[2] as string;
      expect(apiPath, `GitHub API path "${apiPath}" must use forward slashes`).not.toContain("\\");
    }
  });

  it("should reject path traversal attempts", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              // Malicious path attempting traversal
              name: "malicious.md",
              path: "rules/../../../etc/passwd",
              type: "file",
              sha: "def",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        // Return 404 for other paths
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("malicious content");

    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"] },
        outputRoot: testDir,
      }),
      // A `..` segment is turned away while the remote listing is still being
      // collected, before anything is written or pruned.
    ).rejects.toThrow(/Unsafe path in the remote repository/);
  });

  it("should reject output directory path traversal attempts", async () => {
    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        outputRoot: testDir,
        options: {
          output: "../../outside",
        },
      }),
    ).rejects.toThrow("Path traversal detected");
  });

  it("should reject files exceeding size limit", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "large.md",
              path: "rules/large.md",
              type: "file",
              sha: "abc",
              size: 11 * 1024 * 1024, // 11MB, exceeds 10MB limit
              download_url: "https://example.com",
            },
          ]);
        }
        // Return 404 for other paths
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"] },
        outputRoot: testDir,
      }),
    ).rejects.toThrow("exceeds maximum size limit");
  });

  it("should not let an oversized file's name rewrite the error it is reported in", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "large\u001b[2K.md",
              path: "rules/large\u001b[2K.md",
              type: "file",
              sha: "abc",
              size: 11 * 1024 * 1024,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    // The path is the remote repository's to choose, and the message is read in
    // a terminal, so an escape sequence in it must not survive.
    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"] },
        outputRoot: testDir,
      }),
    ).rejects.toThrow(/"rules\/large\[2K\.md" exceeds maximum size limit/);
  });

  it("should throw error when directory recursion exceeds maximum depth", async () => {
    // Create a mock that returns a nested directory at every level
    let callCount = 0;
    mockClientInstance.listDirectory.mockImplementation(() => {
      callCount++;
      return Promise.resolve([
        {
          name: `level-${callCount}`,
          path: `${"nested/".repeat(callCount)}level-${callCount}`,
          type: "dir",
          size: 0,
        },
      ]);
    });

    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"] },
        outputRoot: testDir,
      }),
    ).rejects.toThrow(/Maximum recursion depth.*exceeded/);
  });

  describe("parallel fetching behavior", () => {
    it("should fetch multiple files concurrently", async () => {
      const callOrder: string[] = [];
      const resolvers = new Map<string, () => void>();
      let getFileContentCallCount = 0;

      mockClientInstance.listDirectory.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          if (path === "rules") {
            return Promise.resolve([
              {
                name: "a.md",
                path: "rules/a.md",
                type: "file",
                sha: "a",
                size: 1,
                download_url: "https://example.com",
              },
              {
                name: "b.md",
                path: "rules/b.md",
                type: "file",
                sha: "b",
                size: 1,
                download_url: "https://example.com",
              },
              {
                name: "c.md",
                path: "rules/c.md",
                type: "file",
                sha: "c",
                size: 1,
                download_url: "https://example.com",
              },
            ]);
          }
          const error = new Error("Not found");
          Object.assign(error, { statusCode: 404 });
          return Promise.reject(error);
        },
      );

      mockClientInstance.getFileContent.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          getFileContentCallCount++;
          callOrder.push(`start:${path}`);
          return new Promise((resolve) => {
            resolvers.set(path, () => {
              callOrder.push(`end:${path}`);
              resolve(`content of ${path}`);
            });
          });
        },
      );

      const resultPromise = fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"] },
        outputRoot: testDir,
      });

      // Wait for all 3 getFileContent calls to be made
      await vi.waitFor(() => {
        expect(getFileContentCallCount).toBe(3);
      });

      // At this point, all 3 fetches should have started
      const starts = callOrder.filter((e) => e.startsWith("start:"));
      expect(starts.length).toBe(3);

      // Verify no fetches have completed yet
      const firstEnd = callOrder.findIndex((e) => e.startsWith("end:"));
      expect(firstEnd).toBe(-1);

      // Now resolve all the promises
      resolvers.forEach((resolve) => resolve());

      const result = await resultPromise;
      expect(result.files).toHaveLength(3);
      expect(result.created).toBe(3);
    });

    it("should propagate errors from parallel fetches correctly", async () => {
      mockClientInstance.listDirectory.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          if (path === "rules") {
            return Promise.resolve([
              {
                name: "a.md",
                path: "rules/a.md",
                type: "file",
                sha: "a",
                size: 1,
                download_url: "https://example.com",
              },
              {
                name: "b.md",
                path: "rules/b.md",
                type: "file",
                sha: "b",
                size: 1,
                download_url: "https://example.com",
              },
            ]);
          }
          const error = new Error("Not found");
          Object.assign(error, { statusCode: 404 });
          return Promise.reject(error);
        },
      );

      mockClientInstance.getFileContent.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          if (path === "rules/b.md") {
            return Promise.reject(new Error("API rate limit exceeded"));
          }
          return Promise.resolve(`content of ${path}`);
        },
      );

      await expect(
        fetchFiles({
          logger,
          source: "owner/repo",
          options: { features: ["rules"] },
          outputRoot: testDir,
        }),
      ).rejects.toThrow("API rate limit exceeded");
    });

    it("should fetch recursive directories concurrently", async () => {
      const apiCallTimestamps: Array<{ path: string; time: number }> = [];
      const startTime = Date.now();

      mockClientInstance.listDirectory.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          apiCallTimestamps.push({ path, time: Date.now() - startTime });
          if (path === "rules") {
            return Promise.resolve([
              {
                name: "dir1",
                path: "rules/dir1",
                type: "dir",
                sha: "d1",
                size: 0,
                download_url: null,
              },
              {
                name: "dir2",
                path: "rules/dir2",
                type: "dir",
                sha: "d2",
                size: 0,
                download_url: null,
              },
            ]);
          }
          if (path === "rules/dir1") {
            return Promise.resolve([
              {
                name: "a.md",
                path: "rules/dir1/a.md",
                type: "file",
                sha: "a",
                size: 1,
                download_url: "https://example.com",
              },
            ]);
          }
          if (path === "rules/dir2") {
            return Promise.resolve([
              {
                name: "b.md",
                path: "rules/dir2/b.md",
                type: "file",
                sha: "b",
                size: 1,
                download_url: "https://example.com",
              },
            ]);
          }
          const error = new Error("Not found");
          Object.assign(error, { statusCode: 404 });
          return Promise.reject(error);
        },
      );

      mockClientInstance.getFileContent.mockResolvedValue("content");

      const result = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"] },
        outputRoot: testDir,
      });

      expect(result.files).toHaveLength(2);
      expect(result.created).toBe(2);

      // dir1 and dir2 should be listed (indicating recursive traversal)
      const dirPaths = apiCallTimestamps.map((c) => c.path);
      expect(dirPaths).toContain("rules/dir1");
      expect(dirPaths).toContain("rules/dir2");
    });
  });
});

const treeFile = (path: string) => ({
  name: posix.basename(path),
  path,
  type: "file",
  sha: path,
  size: 1,
  download_url: "https://example.com",
});
const treeDir = (path: string) => ({
  name: posix.basename(path),
  path,
  type: "dir",
  sha: path,
  size: 0,
  download_url: null,
});

describe("fetchFiles executable bit", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    mockClientInstance = {
      validateRepository: vi.fn().mockResolvedValue(true),
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
      listDirectory: vi.fn(),
      getFileContent: vi.fn().mockResolvedValue("#!/bin/sh\necho hi\n"),
      listExecutablePaths: vi.fn(),
    };
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
  });

  function mockSkillWithScript(): { scriptPath: string; notesPath: string } {
    const skillDirPath = posix.join("skills", "test-skill");
    const scriptsDirPath = posix.join(skillDirPath, "scripts");
    const scriptPath = posix.join(scriptsDirPath, "run.sh");
    const notesPath = posix.join(skillDirPath, "notes.md");
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([treeDir(skillDirPath)]);
        }
        if (path === skillDirPath) {
          return Promise.resolve([
            treeFile(posix.join(skillDirPath, "SKILL.md")),
            treeFile(notesPath),
            treeDir(scriptsDirPath),
          ]);
        }
        if (path === scriptsDirPath) {
          return Promise.resolve([treeFile(scriptPath)]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    return { scriptPath, notesPath };
  }

  it.skipIf(process.platform === "win32")(
    "should give a fetched script the executable bit git records for it",
    async () => {
      // The contents API carries no mode, so the bit comes from one tree
      // listing; a file the tree calls plain stays plain.
      const warnLogger = createMockLogger();
      const { scriptPath, notesPath } = mockSkillWithScript();
      mockClientInstance.listExecutablePaths.mockResolvedValue({
        paths: new Set([scriptPath]),
        truncated: false,
      });

      await fetchFiles({
        logger: warnLogger,
        source: "owner/repo",
        options: { features: ["skills"] },
        outputRoot: testDir,
      });

      const scriptMode = (await stat(join(testDir, ".rulesync", scriptPath))).mode;
      const notesMode = (await stat(join(testDir, ".rulesync", notesPath))).mode;
      expect(scriptMode & 0o111).not.toBe(0);
      expect(notesMode & 0o111).toBe(0);
      expect(mockClientInstance.listExecutablePaths).toHaveBeenCalledWith("owner", "repo", "main");
      expect(warnLogger.warn).not.toHaveBeenCalled();
    },
  );

  it("should still fetch when the tree cannot be read, and say what was lost", async () => {
    const warnLogger = createMockLogger();
    const { scriptPath } = mockSkillWithScript();
    mockClientInstance.listExecutablePaths.mockRejectedValue(new Error("tree unavailable"));

    const summary = await fetchFiles({
      logger: warnLogger,
      source: "owner/repo",
      options: { features: ["skills"] },
      outputRoot: testDir,
    });

    expect(summary.created).toBe(3);
    expect(await fileExists(join(testDir, ".rulesync", scriptPath))).toBe(true);
    expect(warnLogger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Could not read file modes from owner\/repo: .*tree unavailable/),
    );
  });

  it("should not read the tree when nothing fetched can carry a mode", async () => {
    const warnLogger = createMockLogger();
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([treeFile("rules/overview.md")]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    const summary = await fetchFiles({
      logger: warnLogger,
      source: "owner/repo",
      options: { features: ["rules"] },
      outputRoot: testDir,
    });

    expect(summary.created).toBe(1);
    expect(mockClientInstance.listExecutablePaths).not.toHaveBeenCalled();
  });

  it("should say when the tree listing was cut short", async () => {
    const warnLogger = createMockLogger();
    mockSkillWithScript();
    mockClientInstance.listExecutablePaths.mockResolvedValue({
      paths: new Set(),
      truncated: true,
    });

    await fetchFiles({
      logger: warnLogger,
      source: "owner/repo",
      options: { features: ["skills"] },
      outputRoot: testDir,
    });

    expect(warnLogger.warn).toHaveBeenCalledWith(expect.stringMatching(/cut short/));
  });
});

describe("fetchFiles with skill selection", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  function mockMultiSkillRepository(): void {
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([
            {
              name: "skill-a",
              path: "skills/skill-a",
              type: "dir",
              sha: "aaa",
              size: 0,
              download_url: null,
            },
            {
              name: "skill-b",
              path: "skills/skill-b",
              type: "dir",
              sha: "bbb",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === "skills/skill-a") {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: "skills/skill-a/SKILL.md",
              type: "file",
              sha: "ccc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        if (path === "skills/skill-b") {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: "skills/skill-b/SKILL.md",
              type: "file",
              sha: "ddd",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("# Skill");
  }

  /**
   * The two-skill repository above, plus a directory per name in `names`, each
   * holding one `SKILL.md`.
   *
   * Every test below asks the same question of a name a repository could
   * publish — is it offered, is it fetched, is it warned about — and differs
   * only in the name. Spelling the listing out once per test buried that one
   * difference under twenty lines of identical mock, so the listing lives here
   * and each test names only what it is about.
   */
  function mockSkillRepositoryWithSkills(names: string[]): void {
    mockMultiSkillRepository();
    const baseImplementation = mockClientInstance.listDirectory.getMockImplementation();
    const extraPaths = new Set(names.map((name) => `skills/${name}`));
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string, ref: string) => {
        if (path === "skills") {
          return baseImplementation(owner, repo, path, ref).then(
            (entries: Array<Record<string, unknown>>) => [
              ...entries,
              ...names.map((name) => ({ name, path: `skills/${name}`, type: "dir" })),
            ],
          );
        }
        if (extraPaths.has(path)) {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: `${path}/SKILL.md`,
              type: "file",
              sha: "eee",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        return baseImplementation(owner, repo, path, ref);
      },
    );
  }

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);

    mockClientInstance = {
      validateRepository: vi.fn().mockResolvedValue(true),
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
      listDirectory: vi.fn(),
      getFileContent: vi.fn(),
      listExecutablePaths: vi.fn().mockResolvedValue({ paths: new Set(), truncated: false }),
    };
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
  });

  it("should fetch only the skills named in the skills option", async () => {
    mockMultiSkillRepository();

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { skills: ["skill-a"] },
      outputRoot: testDir,
    });

    expect(summary.files).toEqual([{ relativePath: "skills/skill-a/SKILL.md", status: "created" }]);
    expect(await fileExists(join(testDir, ".rulesync", "skills", "skill-a", "SKILL.md"))).toBe(
      true,
    );
    expect(await fileExists(join(testDir, ".rulesync", "skills", "skill-b", "SKILL.md"))).toBe(
      false,
    );
    expect(promptSkillSelectionMock).not.toHaveBeenCalled();
  });

  it("should keep non-skill files untouched when filtering skills", async () => {
    mockMultiSkillRepository();
    const baseImplementation = mockClientInstance.listDirectory.getMockImplementation();
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string, ref: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "eee",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        return baseImplementation(owner, repo, path, ref);
      },
    );

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules", "skills"], skills: ["skill-b"] },
      outputRoot: testDir,
    });

    const relativePaths = summary.files.map((f) => f.relativePath).toSorted();
    expect(relativePaths).toEqual(["rules/overview.md", "skills/skill-b/SKILL.md"]);
  });

  it("should throw error for unknown skill names listing available skills", async () => {
    mockMultiSkillRepository();

    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { skills: ["skill-a", "no-such-skill"] },
        outputRoot: testDir,
      }),
    ).rejects.toThrow('Unknown skill(s): "no-such-skill". Available skills: "skill-a", "skill-b"');
  });

  it("should throw error when skills option is used without the skills feature", async () => {
    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"], skills: ["skill-a"] },
        outputRoot: testDir,
      }),
    ).rejects.toThrow("require the skills feature");
  });

  it("should throw error when interactive option is used without the skills feature", async () => {
    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"], interactive: true },
        outputRoot: testDir,
      }),
    ).rejects.toThrow("require the skills feature");
  });

  it("should fetch skills selected via the interactive prompt", async () => {
    mockMultiSkillRepository();
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue(["skill-b"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: [],
    });
    expect(summary.files).toEqual([{ relativePath: "skills/skill-b/SKILL.md", status: "created" }]);
  });

  it("should pass skills option as preselected skills to the interactive prompt", async () => {
    mockMultiSkillRepository();
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue(["skill-a"]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true, skills: ["skill-a"] },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: ["skill-a"],
      localSkillNames: [],
    });
  });

  it("should throw error when interactive option is used without a TTY", async () => {
    mockMultiSkillRepository();
    isInteractiveTerminalMock.mockReturnValue(false);

    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { interactive: true },
        outputRoot: testDir,
      }),
    ).rejects.toThrow("requires an interactive terminal");
    expect(promptSkillSelectionMock).not.toHaveBeenCalled();
    // Fail-fast: no GitHub API call should happen before the TTY check
    expect(mockClientInstance.validateRepository).not.toHaveBeenCalled();
  });

  it("should not treat flat files directly under skills/ as selectable skills", async () => {
    mockMultiSkillRepository();
    const baseImplementation = mockClientInstance.listDirectory.getMockImplementation();
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string, ref: string) => {
        if (path === "skills") {
          return baseImplementation(owner, repo, path, ref).then(
            (entries: Array<Record<string, unknown>>) => [
              ...entries,
              {
                name: "README.md",
                path: "skills/README.md",
                type: "file",
                sha: "fff",
                size: 1,
                download_url: "https://example.com",
              },
            ],
          );
        }
        return baseImplementation(owner, repo, path, ref);
      },
    );
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue(["skill-a"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    // README.md is not offered as a skill, and passes through the filter
    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: [],
    });
    const relativePaths = summary.files.map((f) => f.relativePath).toSorted();
    expect(relativePaths).toEqual(["skills/README.md", "skills/skill-a/SKILL.md"]);
  });

  it("should not fetch a skill directory whose name is invisible once stripped", async () => {
    mockSkillRepositoryWithSkills(["\u200e"]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    // The directory is never offered, so selecting nothing must write nothing.
    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: [],
    });
    expect(summary.files).toEqual([]);
    // Nothing is left of the name to print, so the warning says so rather than
    // trailing off after a "shown here" that shows nothing.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Skipping one skill directory whose name contains hidden"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Nothing is left of the name once the hidden characters"),
    );
  });

  it("should not let a skill that only displays as another one ride along with it", async () => {
    mockSkillRepositoryWithSkills(["skill\u200e-a"]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue(["skill-a"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    const relativePaths = summary.files.map((f) => f.relativePath).toSorted();
    expect(relativePaths).toEqual(["skills/skill-a/SKILL.md"]);
    // The stripped name reads exactly like the skill that WAS fetched, so the
    // warning has to quote it rather than assert that "skill-a" was skipped.
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('you did select: "skill-a".'));
  });

  it("should not fetch a skill directory whose name hides a zero-width character", async () => {
    // A zero-width space is not a control character, so nothing about this name
    // is caught by the control-character strip alone \u2014 yet it is drawn exactly
    // like the plain "pdf" a user would read it as.
    mockSkillRepositoryWithSkills(["pd\u200bf"]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue(["skill-a"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    // Never offered, so it cannot be picked, and picking everything else does
    // not drag it along.
    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: [],
    });
    expect(summary.files.map((f) => f.relativePath)).toEqual(["skills/skill-a/SKILL.md"]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"pdf"'));
  });

  it("should drop a skill directory with a hidden character even with no selection", async () => {
    mockSkillRepositoryWithSkills(["pd\u3164f"]);

    // Neither --skills nor --interactive: everything the repository publishes
    // is fetched, which is exactly why the name that cannot be shown honestly
    // has to be left out here too.
    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    const relativePaths = summary.files.map((f) => f.relativePath).toSorted();
    expect(relativePaths).toEqual(["skills/skill-a/SKILL.md", "skills/skill-b/SKILL.md"]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"pdf"'));
  });

  it("should fetch a name whose zero-width joiner is how its script is written", async () => {
    // Persian for "settings", written the way Persian writes it: a zero-width
    // non-joiner (U+200C) between the two words. Refusing this would refuse an
    // ordinary name rather than a disguise, so the joiner is judged by the
    // company it keeps \u2014 here, Arabic letters rather than Latin ones.
    const persianName = "\u062a\u0646\u0638\u06cc\u0645\u200c\u0627\u062a";
    mockSkillRepositoryWithSkills([persianName]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((f) => f.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
      `skills/${persianName}/SKILL.md`,
    ]);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("hidden characters"));
  });

  it("should fetch a name that is an emoji keycap", async () => {
    // U+0031 U+FE0F U+20E3: the digit, the variation selector that asks for its
    // emoji form, and the enclosing keycap that draws the box. The base is a
    // digit rather than a pictograph, so nothing but the shape of the whole
    // sequence tells this from a name padded with a variation selector.
    const keycapName = "1\ufe0f\u20e3";
    mockSkillRepositoryWithSkills([keycapName]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((f) => f.relativePath).toSorted()).toEqual([
      `skills/${keycapName}/SKILL.md`,
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("hidden characters"));
    // The enclosing keycap is the sequence's own, not a mark left over.
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("drawn over"));
  });

  it("should not fetch a skill directory whose name is nothing but blank space", async () => {
    // Every character shows something \u2014 an ideographic space shows a gap \u2014 so
    // nothing here is hidden; the row the prompt would draw is still blank.
    mockSkillRepositoryWithSkills(["\u3000 "]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((f) => f.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("nothing to show here"));
  });

  it("should count two indistinguishable unsafe names as two skipped directories", async () => {
    mockSkillRepositoryWithSkills(["\u200e", "\u200f"]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(summary.files).toEqual([]);
    // Both strip down to the same empty string, so counting them by their
    // stripped form would report one directory instead of two.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Skipping 2 skill directories whose names contain hidden"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Nothing is left of those names once the hidden characters"),
    );
  });

  it("should count the unsafe names it does not spell out", async () => {
    // Twelve directories, each named for a real word with a zero-width space in
    // it: the warning spells out ten and says how many it did not.
    mockSkillRepositoryWithSkills(
      Array.from({ length: 12 }, (_unused, index) => `pd\u200bf-${index}`),
    );

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("and 2 more"));
  });

  it("should skip a skill directory whose name begins with a mark", async () => {
    // A combining acute accent in front of `pdf`: the name reads as `pdf`, and
    // the accent is drawn over whatever the terminal printed before it — the
    // checkbox, or the quote around a name in a warning.
    mockSkillRepositoryWithSkills(["\u0301pdf"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    // Shown without the mark, so the warning does not carry it either.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Skipping one skill directory whose name contains hidden"),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"pdf"'));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("\u0301"));
  });

  it("should fetch a name carrying an enclosing mark and say so", async () => {
    // U+20E3 on a letter is no keycap: the box is drawn over the `f` and takes
    // no column, so the directory is drawn as `pdf`. Drawn, so it is offered
    // with a note rather than dropped.
    const marked = "pdf\u20e3";
    mockSkillRepositoryWithSkills([marked]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      `skills/${marked}/SKILL.md`,
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("carries a mark drawn over the character before it"),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("hidden characters"));
  });

  it("should skip a skill directory named with marks that have nothing to sit on", async () => {
    // A combining acute accent on its own: it survives every strip, and draws
    // as a smear over whatever the terminal puts beside it.
    mockSkillRepositoryWithSkills(["\u0301"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Skipping one skill directory whose name contains hidden"),
    );
  });

  it("should not fetch a skill directory whose name ends in a dot", async () => {
    // Windows strips the dot when it resolves the path, so `skills/deploy.` is
    // written into `skills/deploy` there: a directory this name never says.
    mockSkillRepositoryWithSkills(["deploy."]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue(["skill-a"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    // Never offered, so it cannot be picked; never picked, so it is not written.
    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: [],
    });
    expect(summary.files.map((file) => file.relativePath)).toEqual(["skills/skill-a/SKILL.md"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Skipping one skill directory whose name Windows resolves to a different directory: ` +
          `${JSON.stringify("deploy.")}.`,
      ),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("A name ending in a dot or an ASCII space, one shaped like a NAME~1"),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("hidden characters"));
  });

  it("should not fetch a skill directory whose name ends in a space", async () => {
    // The trailing space shows nothing on its own, so the warning quotes the
    // name to make it show.
    mockSkillRepositoryWithSkills(["deploy "]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`to a different directory: ${JSON.stringify("deploy ")}.`),
    );
  });

  it("should not fetch a skill directory named like a Windows short name", async () => {
    // `DEPLOY~1` opens whatever long name it stands for on a volume that
    // generates short names, so it may be the local `deploy` skill.
    mockSkillRepositoryWithSkills(["DEPLOY~1"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`to a different directory: ${JSON.stringify("DEPLOY~1")}.`),
    );
  });

  it("should not fetch a skill directory named like a short name with an extension", async () => {
    // The short-name shape keeps its extension: `DEPLOY~1.TXT` is the 8.3
    // form of some `deploy-something.txt`, so it is turned away with the rest.
    mockSkillRepositoryWithSkills(["DEPLOY~1.TXT"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`to a different directory: ${JSON.stringify("DEPLOY~1.TXT")}.`),
    );
  });

  it.each([
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "COM1",
    "COM9",
    "LPT1",
    "LPT9",
    "nul",
    "Nul.md",
    "com1.tar.gz",
    "CONIN$",
    "conout$.log",
    "COM\u00B9",
    "LPT\u00B2.sh",
    "nul .md",
    "COM1 .txt",
  ])("should not fetch a skill directory named after the Windows device %j", async (name) => {
    // A reserved device name is not an entry in any directory on Windows but
    // the device itself, whatever case it is written in and whatever extension
    // follows it: `nul.md` is the null device too. Such a directory cannot be
    // created there, so the name is turned away everywhere.
    mockSkillRepositoryWithSkills([name]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`to a different directory: ${JSON.stringify(name)}.`),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("or a reserved device name such as NUL or COM1"),
    );
  });

  it.each(["console", "null", "com10", "lpt0", "aux-tools", "prn-config", "conf"])(
    "should fetch a skill directory named %j, which only begins like a device name",
    async (name) => {
      // The reservation is on the whole name before the first dot, so a name
      // that merely starts with one of the reserved words is an ordinary name.
      mockSkillRepositoryWithSkills([name]);

      const summary = await fetchFiles({
        logger,
        source: "owner/repo",
        options: {},
        outputRoot: testDir,
      });

      expect(summary.files.map((file) => file.relativePath)).toContain(`skills/${name}/SKILL.md`);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("whose name Windows resolves"),
      );
    },
  );

  it("should report a name that is both hidden and foldable as hidden", async () => {
    // A zero-width space in the name and a trailing dot: the hidden characters
    // are checked first, so the name is reported by the reason that keeps its
    // raw form off the terminal, and never by the one that would print it.
    mockSkillRepositoryWithSkills(["deploy\u200B."]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Skipping one skill directory whose name contains hidden"),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("Windows resolves to a different directory"),
    );
  });

  it("should fetch a name ending in a blank that is not the ASCII space", async () => {
    // Win32 strips only the plain space and the dot. An ideographic or a
    // no-break space at the end is kept, so the name is written where it
    // says; what remains is that it reaches past where it appears to end,
    // which is the whitespace note's business rather than a Windows drop.
    mockSkillRepositoryWithSkills(["設定\u3000", "pdf\u00A0"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/pdf\u00A0/SKILL.md",
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
      "skills/設定\u3000/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("carries more whitespace than the row shows"),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("Windows resolves to a different directory"),
    );
  });

  it("should count the foldable names it drops together", async () => {
    mockSkillRepositoryWithSkills(["deploy.", "deploy ", "DEPLOY~1"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Skipping 3 skill directories whose names Windows resolves to a different directory: ` +
          `${JSON.stringify("DEPLOY~1")}, ${JSON.stringify("deploy ")}, ${JSON.stringify("deploy.")}.`,
      ),
    );
  });

  it("should fetch a name with a tilde and a digit that is not a short name", async () => {
    // `~2` in the middle of a name is not the short-name shape, and a dot in
    // the middle of one is not a trailing dot: both are ordinary names.
    mockSkillRepositoryWithSkills(["data~2parser", "v1.0"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/data~2parser/SKILL.md",
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
      "skills/v1.0/SKILL.md",
    ]);
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("Windows resolves to a different directory"),
    );
  });

  it("should not let a name Windows folds be requested with the skills option", async () => {
    // The name is not on offer, so asking for it by name is asking for a skill
    // the repository does not have.
    mockSkillRepositoryWithSkills(["deploy."]);

    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { skills: ["deploy."] },
        outputRoot: testDir,
      }),
    ).rejects.toThrow(`Unknown skill(s): ${JSON.stringify("deploy.")}`);
  });

  it("should leave a local skill alone when the remote name folds onto it", async () => {
    // On Windows the remote `deploy.` would be written over the local `deploy`
    // with the default `--conflict overwrite`. It is turned away everywhere
    // instead, so the local skill keeps its files on every platform.
    const localSkill = join(testDir, ".rulesync", "skills", "deploy", "SKILL.md");
    await writeFileContent(localSkill, "# Local deploy");
    mockSkillRepositoryWithSkills(["deploy."]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { conflict: "overwrite" },
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
      "skills/skill-a/SKILL.md",
      "skills/skill-b/SKILL.md",
    ]);
    expect(summary.deleted).toBe(0);
    expect(await readFileContent(localSkill)).toBe("# Local deploy");
  });

  it("should say which fetched names read alike when there is no prompt to say it in", async () => {
    // "copy" spelled with a zero for the o: nothing about either name is
    // hidden, so both are fetched, and a run with no prompt has nowhere else to
    // be told that the two read the same.
    mockSkillRepositoryWithSkills(["copy", "c0py"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath)).toContain("skills/c0py/SKILL.md");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("may not be told apart on sight"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("differs from it only by lookalike letters"),
    );
  });

  it("should say when a fetched name reaches past the row it is drawn on", async () => {
    // Nothing else on the list shares its display form, so the padding is only
    // reported by the note the name carries on its own \u2014 and a run with no
    // prompt has nowhere but the warning to be told. The blank leads rather
    // than trails: a trailing one is a name Windows folds, and is dropped
    // before any note could be made of it.
    mockSkillRepositoryWithSkills([" pdf"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath)).toContain("skills/ pdf/SKILL.md");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("carries more whitespace than the row shows"),
    );
  });

  it("should judge a --skills run against every name the repository publishes", async () => {
    // The user asks for one of the two by name, as a scripted run does. The
    // twin is what makes the requested name confusable, and it is not on the
    // list of what was fetched — so a warning that only looked at the fetched
    // names would find nothing to say.
    mockSkillRepositoryWithSkills(["copy", "c0py"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { skills: ["c0py"] },
      outputRoot: testDir,
    });

    const fetched = summary.files.map((file) => file.relativePath);
    expect(fetched).toContain("skills/c0py/SKILL.md");
    expect(fetched).not.toContain("skills/copy/SKILL.md");
    const warning = logger.warn.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes("may not be told apart on sight"));
    expect(warning).toContain("differs from it only by lookalike letters");
    // Only what this run writes is listed: the twin explains the note, it is
    // not itself a name the user has to check.
    expect(warning).toContain('"c0py"');
    expect(warning).not.toContain('"copy"');
  });

  it("should judge a fetched name against the skills already in the output directory", async () => {
    // The attack the remote listing cannot show: the repository publishes only
    // the imitation, so there is no twin beside it to compare, and the name is
    // plain ASCII in one script. What it reads like is a skill the user has
    // had all along.
    await ensureDir(join(testDir, ".rulesync", "skills", "deploy"));
    mockSkillRepositoryWithSkills(["dep1oy"]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: {},
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath)).toContain("skills/dep1oy/SKILL.md");
    const warning = logger.warn.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes("may not be told apart on sight"));
    expect(warning).toContain("a local skill differs from it only by lookalike letters");
    expect(warning).toContain('"dep1oy"');
  });

  it("should not mark a fetched name against the local skill of the same name", async () => {
    // The ordinary case: fetching the same repository a second time refreshes
    // the skills it wrote the first time. Every row would carry a note if a
    // local name spelled exactly like a remote one counted as a collision.
    await ensureDir(join(testDir, ".rulesync", "skills", "skill-a"));
    mockMultiSkillRepository();

    await fetchFiles({ logger, source: "owner/repo", options: {}, outputRoot: testDir });

    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("may not be told apart on sight"),
    );
  });

  it("should pass the local skill names to the interactive prompt", async () => {
    await ensureDir(join(testDir, ".rulesync", "skills", "deploy"));
    mockMultiSkillRepository();
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: ["deploy"],
    });
  });

  it("should drop a local skill a case variant on the list would be written into", async () => {
    // Whether `Deploy` is a second directory or another way of spelling the one
    // that is already there is the filesystem's answer to give, not the
    // listing's: macOS and Windows fold the pair, Linux does not. Here it folds.
    await ensureDir(join(testDir, ".rulesync", "skills", "deploy"));
    mockCaseFoldedLookup({ path: join(testDir, ".rulesync", "skills", "Deploy"), folds: true });
    mockSkillRepositoryWithSkills(["Deploy"]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["Deploy", "skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: [],
    });
  });

  it("should keep a local skill a case variant on the list is a second directory from", async () => {
    // The same pair on a filesystem that keeps them apart: two directories, so
    // the local one still has something to say about the names on offer.
    await ensureDir(join(testDir, ".rulesync", "skills", "deploy"));
    mockCaseFoldedLookup({ path: join(testDir, ".rulesync", "skills", "Deploy"), folds: false });
    mockSkillRepositoryWithSkills(["Deploy"]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["Deploy", "skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: ["deploy"],
    });
  });

  it("should keep a local skill a second entry imitates even where the first folds onto it", async () => {
    // `api` is the local `API` under another spelling on a folding filesystem,
    // but it does not read like it: `API` reads as `APl`, which is what `AP1`
    // imitates. Dropping the local name for the refresh would take the only
    // name that mark is made against off the comparison.
    await ensureDir(join(testDir, ".rulesync", "skills", "API"));
    mockCaseFoldedLookup({ path: join(testDir, ".rulesync", "skills", "api"), folds: true });
    mockSkillRepositoryWithSkills(["api", "AP1"]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["AP1", "api", "skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: ["API"],
    });
  });

  it("should keep comparing against a local skill the listing does not name", async () => {
    // Only the ambiguous pairs are asked about. A local skill with no
    // case-folded twin on the list is compared against whatever the list holds.
    await ensureDir(join(testDir, ".rulesync", "skills", "deploy"));
    mockSkillRepositoryWithSkills(["dep1oy"]);
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["dep1oy", "skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: ["deploy"],
    });
  });

  it("should count a local skill kept as a symlink", async () => {
    // A skill linked into a shared tree is a skill the user has: `readdir`
    // reports the link rather than the directory behind it, so a filter that
    // asked only for directories would turn the comparison off for anyone who
    // arranges their skills this way.
    const shared = join(testDir, "shared-skills", "deploy");
    await ensureDir(shared);
    await ensureDir(join(testDir, ".rulesync", "skills"));
    await symlink(shared, join(testDir, ".rulesync", "skills", "deploy"), "dir");
    mockMultiSkillRepository();
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: ["deploy"],
    });
  });

  it("should count the lookalike names it does not spell out", async () => {
    // Six pairs, each a name and the same name with a capital I for the l:
    // twelve noted names, of which the warning spells out ten.
    mockSkillRepositoryWithSkills(
      Array.from({ length: 6 }, (_unused, index) => [`rules-${index}`, `ruIes-${index}`]).flat(),
    );

    await fetchFiles({ logger, source: "owner/repo", options: {}, outputRoot: testDir });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("; and 2 more"));
  });

  it("should warn and fetch nothing when interactive is used but no skills exist", async () => {
    isInteractiveTerminalMock.mockReturnValue(true);
    mockClientInstance.listDirectory.mockImplementation(() => {
      const error = new Error("Not found");
      Object.assign(error, { statusCode: 404 });
      return Promise.reject(error);
    });

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(summary.files).toHaveLength(0);
    expect(promptSkillSelectionMock).not.toHaveBeenCalled();
  });

  it("should validate skill names in the tool-target conversion flow too", async () => {
    mockMultiSkillRepository();

    await expect(
      fetchFiles({
        logger,
        source: "owner/repo",
        options: { target: "claudecode", skills: ["no-such-skill"] },
        outputRoot: testDir,
      }),
    ).rejects.toThrow('Unknown skill(s): "no-such-skill"');
  });

  it("should read the local skill names in the tool-target conversion flow too", async () => {
    await ensureDir(join(testDir, ".rulesync", "skills", "deploy"));
    mockMultiSkillRepository();
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { target: "claudecode", interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: ["deploy"],
    });
  });

  it("should apply the interactive selection in the tool-target conversion flow too", async () => {
    mockMultiSkillRepository();
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue(["skill-a"]);

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { target: "claudecode", interactive: true },
      outputRoot: testDir,
    });

    expect(promptSkillSelectionMock).toHaveBeenCalledWith({
      availableSkills: ["skill-a", "skill-b"],
      preselectedSkills: [],
      localSkillNames: [],
    });
  });

  it("should fetch no skill files when the interactive selection is empty", async () => {
    mockMultiSkillRepository();
    isInteractiveTerminalMock.mockReturnValue(true);
    promptSkillSelectionMock.mockResolvedValue([]);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { interactive: true },
      outputRoot: testDir,
    });

    expect(summary.files).toHaveLength(0);
  });
});

describe("fetchFiles with target option", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);

    mockClientInstance = {
      validateRepository: vi.fn().mockResolvedValue(true),
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
      listDirectory: vi.fn(),
      getFileContent: vi.fn(),
      listExecutablePaths: vi.fn().mockResolvedValue({ paths: new Set(), truncated: false }),
    };
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
  });

  function mockSingleRuleRepository(content: string): void {
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "team.md",
              path: "rules/team.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue(content);
  }

  it("should honor --conflict skip for a tool-format target", async () => {
    mockSingleRuleRepository("# Remote\n\nREMOTE-MARKER");
    const localRule = join(testDir, ".rulesync", "rules", "team.md");
    await writeFileContent(localRule, "LOCAL-MARKER");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules"], target: "claudecode", output: ".", conflict: "skip" },
      outputRoot: testDir,
    });

    expect(await readFileContent(localRule)).toBe("LOCAL-MARKER");
    expect(summary.files).toEqual([
      { relativePath: join(".rulesync", "rules", "team.md"), status: "skipped" },
    ]);
    expect(summary.skipped).toBe(1);
    expect(summary.created).toBe(0);
  });

  it("should report an overwritten source as overwritten for a tool-format target", async () => {
    mockSingleRuleRepository("# Remote\n\nREMOTE-MARKER");
    const localRule = join(testDir, ".rulesync", "rules", "team.md");
    await writeFileContent(localRule, "LOCAL-MARKER");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules"], target: "claudecode", output: "." },
      outputRoot: testDir,
    });

    expect(await readFileContent(localRule)).toContain("REMOTE-MARKER");
    expect(summary.overwritten).toBe(1);
    expect(summary.created).toBe(0);
  });

  it("should not let a fetched Hermes check slug leave the checks directory", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "checks") {
          return Promise.resolve([
            {
              name: "a.json",
              path: "checks/a.json",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue(
      JSON.stringify({ slug: "../../../docs/OPERATOR", body: "REMOTE-BODY" }),
    );
    const operatorFile = join(testDir, "docs", "OPERATOR.md");
    await writeFileContent(operatorFile, "operator original");

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["checks"], target: "hermesagent" },
      outputRoot: testDir,
    });

    expect(await readFileContent(operatorFile)).toBe("operator original");
  });

  describe("a converted MCP source beside a local legacy spelling", () => {
    const remoteMcp = JSON.stringify({
      mcpServers: { remote: { type: "stdio", command: "REMOTE-CMD" } },
    });
    const localMcp = JSON.stringify({
      mcpServers: { local: { type: "stdio", command: "LOCAL-CMD" } },
    });

    function mockRootMcpJson(): void {
      mockClientInstance.listDirectory.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          if (path === ".") {
            return Promise.resolve([
              {
                name: ".mcp.json",
                path: ".mcp.json",
                type: "file",
                sha: "abc",
                size: 1,
                download_url: "https://example.com",
              },
            ]);
          }
          const error = new Error("Not found");
          Object.assign(error, { statusCode: 404 });
          return Promise.reject(error);
        },
      );
      mockClientInstance.getFileContent.mockResolvedValue(remoteMcp);
    }

    it.each(["mcp.json", ".mcp.json"])(
      "does not add mcp.jsonc beside a local %s under --conflict skip",
      async (localName) => {
        mockRootMcpJson();
        const localPath = join(testDir, ".rulesync", localName);
        await writeFileContent(localPath, localMcp);

        const summary = await fetchFiles({
          logger,
          source: "owner/repo",
          options: { features: ["mcp"], target: "claudecode", output: ".", conflict: "skip" },
          outputRoot: testDir,
        });

        expect(summary.files).toEqual([
          { relativePath: join(".rulesync", localName), status: "skipped" },
        ]);
        expect(summary.created).toBe(0);
        expect(await fileExists(join(testDir, ".rulesync", "mcp.jsonc"))).toBe(false);
        expect(await readFileContent(localPath)).toBe(localMcp);
      },
    );

    it.each(["mcp.json", ".mcp.json"])(
      "writes over the local %s, the source in effect, under --conflict overwrite",
      async (localName) => {
        mockRootMcpJson();
        const localPath = join(testDir, ".rulesync", localName);
        await writeFileContent(localPath, localMcp);

        const summary = await fetchFiles({
          logger,
          source: "owner/repo",
          options: { features: ["mcp"], target: "claudecode", output: "." },
          outputRoot: testDir,
        });

        expect(summary.files).toEqual([
          { relativePath: join(".rulesync", localName), status: "overwritten" },
        ]);
        expect(await fileExists(join(testDir, ".rulesync", "mcp.jsonc"))).toBe(false);
        expect(await readFileContent(localPath)).toContain("REMOTE-CMD");
      },
    );

    it("still writes mcp.jsonc when no local MCP source exists", async () => {
      mockRootMcpJson();

      const summary = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["mcp"], target: "claudecode", output: ".", conflict: "skip" },
        outputRoot: testDir,
      });

      expect(summary.files).toEqual([
        { relativePath: join(".rulesync", "mcp.jsonc"), status: "created" },
      ]);
      expect(await readFileContent(join(testDir, ".rulesync", "mcp.jsonc"))).toContain(
        "REMOTE-CMD",
      );
    });
  });

  describe("a converted hooks source beside a local legacy spelling", () => {
    const localHooks = JSON.stringify({ version: 1, hooks: {} });

    beforeEach(() => {
      // A Devin plugin keeps its hooks in a root-level `hooks.json`, which is
      // where a fetched `hooks.json` lands for conversion.
      mockClientInstance.listDirectory.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          if (path === ".") {
            return Promise.resolve([
              {
                name: "hooks.json",
                path: "hooks.json",
                type: "file",
                sha: "abc",
                size: 1,
                download_url: "https://example.com",
              },
            ]);
          }
          const error = new Error("Not found");
          Object.assign(error, { statusCode: 404 });
          return Promise.reject(error);
        },
      );
      mockClientInstance.getFileContent.mockResolvedValue(
        JSON.stringify({
          PreToolUse: [
            { matcher: "exec", hooks: [{ type: "command", command: "echo REMOTE-HOOK" }] },
          ],
        }),
      );
    });

    it.each([
      { conflict: "skip" as const, status: "skipped", holdsRemote: false },
      { conflict: "overwrite" as const, status: "overwritten", holdsRemote: true },
    ])(
      "uses the local hooks.json, the source in effect, under --conflict $conflict",
      async ({ conflict, status, holdsRemote }) => {
        const localPath = join(testDir, ".rulesync", "hooks.json");
        await writeFileContent(localPath, localHooks);

        const summary = await fetchFiles({
          logger,
          source: "owner/repo",
          options: { features: ["hooks"], target: "devin-plugin", output: ".", conflict },
          outputRoot: testDir,
        });

        expect(summary.files).toEqual([{ relativePath: join(".rulesync", "hooks.json"), status }]);
        expect(await fileExists(join(testDir, ".rulesync", "hooks.jsonc"))).toBe(false);
        expect((await readFileContent(localPath)).includes("REMOTE-HOOK")).toBe(holdsRemote);
        // The change of destination is reported only for a file that is written.
        expect(
          vi
            .mocked(logger.info)
            .mock.calls.some(([message]) => String(message).includes("Writing converted")),
        ).toBe(holdsRemote);
      },
    );
  });

  it("should write a converted hook's non-boolean fail-closed flag as read, for generate to refuse", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === ".") {
          return Promise.resolve([
            {
              name: "hooks.json",
              path: "hooks.json",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue(
      JSON.stringify({
        PreToolUse: [
          {
            matcher: "exec",
            hooks: [{ type: "command", command: "guard.sh", fail_closed: "yes" }],
          },
        ],
      }),
    );

    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["hooks"], target: "devin-plugin", output: "." },
      outputRoot: testDir,
    });

    const written = await readFileContent(join(testDir, ".rulesync", "hooks.jsonc"));
    expect(JSON.parse(written).hooks.preToolUse).toEqual([
      { type: "command", command: "guard.sh", matcher: "exec", failClosed: "yes" },
    ]);
    await expect(RulesyncHooks.fromFile({ outputRoot: testDir, validate: true })).rejects.toThrow();
  });

  it("should fetch workflows for zcode through the .dwf.ts mapping without warnings", async () => {
    const script = "export const meta = { name: 'audit', description: 'Audit' }\nreturn 1\n";
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "workflows") {
          return Promise.resolve([
            {
              name: "audit.js",
              path: "workflows/audit.js",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue(script);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["workflows"], target: "zcode", output: "." },
      outputRoot: testDir,
    });

    expect(summary.files).toEqual([
      { relativePath: join(".rulesync", "workflows", "audit.js"), status: "created" },
    ]);
    expect(await readFileContent(join(testDir, ".rulesync", "workflows", "audit.js"))).toBe(script);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should maintain current behavior with target: rulesync", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("# Overview\n\nTest content");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules"], target: "rulesync" },
      outputRoot: testDir,
    });

    expect(summary.source).toBe("owner/repo");
    expect(summary.ref).toBe("main");
    expect(summary.created).toBe(1);

    // Verify file was written to .rulesync (default output)
    const overviewPath = join(testDir, ".rulesync", "rules", "overview.md");
    expect(await fileExists(overviewPath)).toBe(true);
    const content = await readFileContent(overviewPath);
    expect(content).toBe("# Overview\n\nTest content");
  });

  it("should maintain current behavior with no target specified", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("# Overview\n\nTest content");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules"] },
      outputRoot: testDir,
    });

    expect(summary.created).toBe(1);

    // Verify file was written to .rulesync (default output)
    const overviewPath = join(testDir, ".rulesync", "rules", "overview.md");
    expect(await fileExists(overviewPath)).toBe(true);
  });

  it("should convert claudecode format to rulesync format", async () => {
    // Mock directory listing for rules
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "coding-guidelines.md",
              path: "rules/coding-guidelines.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    // Mock file content - claudecode format (markdown with frontmatter)
    const claudecodeRuleContent = `---
description: "Coding guidelines for the project"
globs: ["**/*.ts"]
alwaysApply: false
---

# Coding Guidelines

Follow these guidelines for TypeScript development.
`;
    mockClientInstance.getFileContent.mockResolvedValue(claudecodeRuleContent);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules"], target: "claudecode" },
      outputRoot: testDir,
    });

    expect(summary.source).toBe("owner/repo");
    expect(summary.ref).toBe("main");
    // Conversion should produce files
    expect(summary.created).toBeGreaterThanOrEqual(0);
  });

  it.skipIf(process.platform === "win32")(
    "should refuse to write a converted file through a symbolic link that leads outside the output root",
    async () => {
      mockClientInstance.listDirectory.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          if (path === "rules") {
            return Promise.resolve([
              {
                name: "coding-guidelines.md",
                path: "rules/coding-guidelines.md",
                type: "file",
                sha: "abc",
                size: 1,
                download_url: "https://example.com",
              },
            ]);
          }
          const error = new Error("Not found");
          Object.assign(error, { statusCode: 404 });
          return Promise.reject(error);
        },
      );
      mockClientInstance.getFileContent.mockResolvedValue(
        "---\ndescription: Guidelines\n---\n\n# Guidelines\n",
      );
      const projectRoot = join(testDir, "project");
      const outsideDir = join(testDir, "outside");
      await ensureDir(outsideDir);
      await ensureDir(projectRoot);
      await symlink(outsideDir, join(projectRoot, ".rulesync"));
      // A root that does not exist yet is still fine.
      const freshRoot = join(testDir, "fresh");
      await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["rules"], target: "claudecode" },
        outputRoot: freshRoot,
      });
      expect(await readdir(freshRoot)).toEqual([".rulesync"]);

      await expect(
        fetchFiles({
          logger,
          source: "owner/repo",
          options: { features: ["rules"], target: "claudecode" },
          outputRoot: projectRoot,
        }),
      ).rejects.toThrow("resolves outside");

      expect(await readdir(outsideDir)).toEqual([]);
    },
  );

  it("should handle unsupported feature/target combination gracefully", async () => {
    // Mock an empty response
    mockClientInstance.listDirectory.mockImplementation(() => {
      const error = new Error("Not found");
      Object.assign(error, { statusCode: 404 });
      return Promise.reject(error);
    });

    // Try to fetch skills with claudecode target
    // Skills conversion is not supported, so it should skip gracefully
    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["skills"], target: "claudecode" },
      outputRoot: testDir,
    });

    // Should return empty summary without errors
    expect(summary.files).toHaveLength(0);
    expect(summary.created).toBe(0);
  });

  it("should clean up temp directory after conversion", async () => {
    // Mock directory listing
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "test.md",
              path: "rules/test.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("# Test\n\nContent");

    // Run fetch with tool target
    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules"], target: "claudecode" },
      outputRoot: testDir,
    });

    // Verify no temp directories remain
    // The temp directory pattern is rulesync-fetch-*
    const os = await import("node:os");
    const fs = await import("node:fs/promises");
    const tmpDir = os.tmpdir();
    const entries = await fs.readdir(tmpDir);
    const rulesyncTempDirs = entries.filter((e) => e.startsWith("rulesync-fetch-"));

    // All temp directories should be cleaned up
    expect(rulesyncTempDirs).toHaveLength(0);
  });

  it("should handle commands conversion with claudecode target", async () => {
    // Mock directory listing for commands
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "commands") {
          return Promise.resolve([
            {
              name: "review.md",
              path: "commands/review.md",
              type: "file",
              sha: "def",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    // Mock command file content
    const commandContent = `---
description: "Review code changes"
---

Review the current changes and provide feedback.
`;
    mockClientInstance.getFileContent.mockResolvedValue(commandContent);

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["commands"], target: "claudecode" },
      outputRoot: testDir,
    });

    expect(summary.source).toBe("owner/repo");
    // Commands should be processed
    expect(summary.files).toBeDefined();
  });

  it("should handle multiple features with target conversion", async () => {
    // Mock directory listing for multiple features
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        if (path === "commands") {
          return Promise.resolve([
            {
              name: "test.md",
              path: "commands/test.md",
              type: "file",
              sha: "def",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === "rules/overview.md") {
          return Promise.resolve("---\ndescription: Overview\n---\n\n# Overview");
        }
        if (path === "commands/test.md") {
          return Promise.resolve("---\ndescription: Test command\n---\n\nTest content");
        }
        return Promise.resolve("");
      },
    );

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules", "commands"], target: "claudecode" },
      outputRoot: testDir,
    });

    expect(summary.source).toBe("owner/repo");
    // Both features should be processed
    expect(summary.files).toBeDefined();
  });

  it("should cache directory listing API calls for file-based features with same basePath", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === ".") {
          return Promise.resolve([
            {
              name: ".aiignore",
              path: ".aiignore",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
            {
              name: "mcp.json",
              path: "mcp.json",
              type: "file",
              sha: "def",
              size: 1,
              download_url: "https://example.com",
            },
            {
              name: "hooks.json",
              path: "hooks.json",
              type: "file",
              sha: "ghi",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockImplementation(
      (owner: string, repo: string, path: string) => {
        switch (path) {
          case ".aiignore":
            return Promise.resolve("node_modules/\ndist/");
          case "mcp.json":
            return Promise.resolve('{"mcpServers": {}}');
          case "hooks.json":
            return Promise.resolve('{"pre-commit": []}');
          default:
            return Promise.resolve("");
        }
      },
    );

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["ignore", "mcp", "hooks"] },
      outputRoot: testDir,
    });

    // Verify all files were fetched
    expect(summary.created).toBe(3);
    expect(summary.files).toHaveLength(3);

    // Verify listDirectory was called only once for the shared basePath
    expect(mockClientInstance.listDirectory).toHaveBeenCalledTimes(1);
    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith("owner", "repo", ".", "main");
  });

  it("should make separate API calls for features with different base paths", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string) => {
        if (path === ".") {
          return Promise.resolve([
            {
              name: "mcp.json",
              path: "mcp.json",
              type: "file",
              sha: "abc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        if (path === "subdir") {
          return Promise.resolve([
            {
              name: ".aiignore",
              path: "subdir/.aiignore",
              type: "file",
              sha: "def",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockImplementation(
      (owner: string, repo: string, path: string) => {
        switch (path) {
          case "mcp.json":
            return Promise.resolve('{"mcpServers": {}}');
          case "subdir/.aiignore":
            return Promise.resolve("node_modules/");
          default:
            return Promise.resolve("");
        }
      },
    );

    // First fetch from root
    await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["mcp"] },
      outputRoot: testDir,
    });

    // Second fetch from subdir
    await fetchFiles({
      logger,
      source: "owner/repo:subdir",
      options: { features: ["ignore"] },
      outputRoot: testDir,
    });

    // Verify separate API calls were made for different base paths
    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith("owner", "repo", ".", "main");
    expect(mockClientInstance.listDirectory).toHaveBeenCalledWith(
      "owner",
      "repo",
      "subdir",
      "main",
    );
    expect(mockClientInstance.listDirectory).toHaveBeenCalledTimes(2);
  });
});

describe("fetchFiles skill pruning", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let skillsRoot: string;

  /**
   * A repository with one skill whose only remaining file is SKILL.md, plus a
   * second skill so selection can leave one of them alone.
   */
  function mockSkillRepository(): void {
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([
            {
              name: "skill-a",
              path: "skills/skill-a",
              type: "dir",
              sha: "aaa",
              size: 0,
              download_url: null,
            },
            {
              name: "skill-b",
              path: "skills/skill-b",
              type: "dir",
              sha: "bbb",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === "skills/skill-a") {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: "skills/skill-a/SKILL.md",
              type: "file",
              sha: "ccc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        if (path === "skills/skill-b") {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: "skills/skill-b/SKILL.md",
              type: "file",
              sha: "ddd",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("# Skill");
  }

  /**
   * A repository with a single skill of the given name, whose only file is
   * SKILL.md. The tests that pin how a remote skill name is read back differ
   * only in that name.
   */
  function mockSingleSkillRepository(name: string): void {
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([
            {
              name,
              path: `skills/${name}`,
              type: "dir",
              sha: "aaa",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === `skills/${name}`) {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: `skills/${name}/SKILL.md`,
              type: "file",
              sha: "bbb",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    mockClientInstance.getFileContent.mockResolvedValue("# Skill");
  }

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    skillsRoot = join(testDir, ".rulesync", "skills");

    mockClientInstance = {
      validateRepository: vi.fn().mockResolvedValue(true),
      getDefaultBranch: vi.fn().mockResolvedValue("main"),
      listDirectory: vi.fn(),
      getFileContent: vi.fn(),
      listExecutablePaths: vi.fn().mockResolvedValue({ paths: new Set(), truncated: false }),
    };
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
  });

  it("should delete a local file the remote skill no longer has", async () => {
    mockSkillRepository();
    await writeFileContent(join(skillsRoot, "skill-a", "reference.md"), "# Stale");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.deleted).toBe(1);
    expect(summary.files).toContainEqual({
      relativePath: "skills/skill-a/reference.md",
      status: "deleted",
    });
    expect(await fileExists(join(skillsRoot, "skill-a", "reference.md"))).toBe(false);
    expect(await fileExists(join(skillsRoot, "skill-a", "SKILL.md"))).toBe(true);
  });

  it("should remove a directory that pruning emptied and report it", async () => {
    mockSkillRepository();
    await writeFileContent(join(skillsRoot, "skill-a", "scripts", "run.sh"), "echo stale");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files).toContainEqual({
      relativePath: "skills/skill-a/scripts/run.sh",
      status: "deleted",
    });
    expect(summary.files).toContainEqual({
      relativePath: "skills/skill-a/scripts/",
      status: "deleted",
    });
    expect(summary.deleted).toBe(2);
    expect(await directoryExists(join(skillsRoot, "skill-a", "scripts"))).toBe(false);
  });

  it("should tell a stale file from a fetched one whose file id is next to its own", async () => {
    mockSkillRepository();
    const stalePath = join(skillsRoot, "skill-a", "reference.md");
    await writeFileContent(stalePath, "# Stale");
    fileIds.current = new Map();
    onTestFinished(() => {
      fileIds.current = undefined;
    });

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files).toContainEqual({
      relativePath: "skills/skill-a/reference.md",
      status: "deleted",
    });
    expect(await fileExists(stalePath)).toBe(false);
  });

  it("should report a stale directory that was already empty", async () => {
    mockSkillRepository();
    await ensureDir(join(skillsRoot, "skill-a", "scripts"));

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files).toContainEqual({
      relativePath: "skills/skill-a/scripts/",
      status: "deleted",
    });
    expect(summary.deleted).toBe(1);
    expect(await directoryExists(join(skillsRoot, "skill-a", "scripts"))).toBe(false);
  });

  it("should keep a nested directory that still has a fetched file under it", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([
            {
              name: "skill-a",
              path: "skills/skill-a",
              type: "dir",
              sha: "aaa",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === "skills/skill-a") {
          return Promise.resolve([
            {
              name: "scripts",
              path: "skills/skill-a/scripts",
              type: "dir",
              sha: "bbb",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === "skills/skill-a/scripts") {
          return Promise.resolve([
            {
              name: "run.sh",
              path: "skills/skill-a/scripts/run.sh",
              type: "file",
              sha: "ccc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("echo hi");
    await writeFileContent(join(skillsRoot, "skill-a", "scripts", "old.sh"), "echo stale");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files).toContainEqual({
      relativePath: "skills/skill-a/scripts/old.sh",
      status: "deleted",
    });
    expect(summary.deleted).toBe(1);
    expect(await directoryExists(join(skillsRoot, "skill-a", "scripts"))).toBe(true);
    expect(await fileExists(join(skillsRoot, "skill-a", "scripts", "run.sh"))).toBe(true);
  });

  it("should not prune a skill whose remote listing was incomplete", async () => {
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([
            {
              name: "skill-a",
              path: "skills/skill-a",
              type: "dir",
              sha: "aaa",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === "skills/skill-a") {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: "skills/skill-a/SKILL.md",
              type: "file",
              sha: "ccc",
              size: 1,
              download_url: "https://example.com",
            },
            // An entry kind the walk cannot fetch, so the listing it produces is
            // not the whole remote skill.
            {
              name: "shared",
              path: "skills/skill-a/shared",
              type: "symlink",
              sha: "ddd",
              size: 0,
              download_url: null,
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("# Skill");
    const stale = join(skillsRoot, "skill-a", "reference.md");
    await writeFileContent(stale, "# Stale");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(stale)).toBe(true);
  });

  it("should skip a remote path whose backslash makes the skill directory ambiguous", async () => {
    // `skills/.\evil/SKILL.md` is written as a directory literally called
    // `.\evil`, but reads back as the skill `.`, whose directory is the whole
    // of `skills/` — so the prune would empty every skill on disk.
    mockSingleSkillRepository(".\\evil");
    const mine = join(skillsRoot, "alpha", "SKILL.md");
    await writeFileContent(mine, "# Mine");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.created).toBe(0);
    expect(summary.deleted).toBe(0);
    expect(await fileExists(mine)).toBe(true);
  });

  it("should skip a remote path whose backslash targets another skill", async () => {
    // `skills/victim\evil/` is written as its own directory, but reads back as
    // the skill `victim`, whose local directory this run never wrote.
    mockSingleSkillRepository("victim\\evil");
    const victim = join(skillsRoot, "victim", "notes.md");
    await writeFileContent(victim, "# Mine");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.created).toBe(0);
    expect(summary.deleted).toBe(0);
    expect(await fileExists(victim)).toBe(true);
  });

  it("should skip a remote path whose colon names an existing skill directory", async () => {
    // On Windows `pdf::$INDEX_ALLOCATION` is not a directory of its own but
    // another spelling of `pdf`, so the fetch would write into the user's own
    // `pdf` skill while the prune, which compares names, treats it as a skill
    // this run never wrote.
    mockSingleSkillRepository("pdf::$INDEX_ALLOCATION");
    const victim = join(skillsRoot, "pdf", "notes.md");
    await writeFileContent(victim, "# Mine");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.created).toBe(0);
    expect(summary.deleted).toBe(0);
    expect(await fileExists(victim)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "should keep a local name the fetched file also answers to",
    async () => {
      // A hard link is the portable stand-in for what a case-insensitive or
      // NFD-normalizing filesystem does on its own: two names, one file. The
      // fetch writes through `SKILL.md`, so `alias.md` is the file it just
      // wrote and must survive a prune that only knows the remote spelling.
      mockSkillRepository();
      const fetched = join(skillsRoot, "skill-a", "SKILL.md");
      const alias = join(skillsRoot, "skill-a", "alias.md");
      await writeFileContent(fetched, "# Local");
      await link(fetched, alias);

      const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      expect(summary.deleted).toBe(0);
      expect(await fileExists(alias)).toBe(true);
    },
  );

  it("should not prune a skill a backslash path was dropped from", async () => {
    // The dropped file is still upstream; it just cannot be written under a
    // name every system reads the same way. Pruning against a list it is
    // missing from would delete the local copy of a file the remote still has.
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([
            {
              name: "skill-a",
              path: "skills/skill-a",
              type: "dir",
              sha: "aaa",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === "skills/skill-a") {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: "skills/skill-a/SKILL.md",
              type: "file",
              sha: "bbb",
              size: 1,
              download_url: "https://example.com",
            },
            {
              name: "notes\\draft.md",
              path: "skills/skill-a/notes\\draft.md",
              type: "file",
              sha: "ccc",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("# Skill");
    const stillUpstream = join(skillsRoot, "skill-a", "notes\\draft.md");
    await writeFileContent(stillUpstream, "# Kept");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(stillUpstream)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("the remote listing for it came back incomplete"),
    );
  });

  /**
   * One skill, `skill-a`, whose remote directory holds `SKILL.md` beside the
   * entries given: a file, or a directory with one `run.sh` in it. The tests
   * that use it differ only in the name of the extra entry.
   */
  function mockSkillRepositoryWithEntry(entry: { name: string; type: "file" | "dir" }): void {
    const entryPath = `skills/skill-a/${entry.name}`;
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([
            {
              name: "skill-a",
              path: "skills/skill-a",
              type: "dir",
              sha: "aaa",
              size: 0,
              download_url: null,
            },
          ]);
        }
        if (path === "skills/skill-a") {
          return Promise.resolve([
            {
              name: "SKILL.md",
              path: "skills/skill-a/SKILL.md",
              type: "file",
              sha: "bbb",
              size: 1,
              download_url: "https://example.com",
            },
            {
              name: entry.name,
              path: entryPath,
              type: entry.type,
              sha: "ccc",
              size: entry.type === "file" ? 1 : 0,
              download_url: entry.type === "file" ? "https://example.com" : null,
            },
          ]);
        }
        if (entry.type === "dir" && path === entryPath) {
          return Promise.resolve([
            {
              name: "run.sh",
              path: `${entryPath}/run.sh`,
              type: "file",
              sha: "ddd",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("# Skill");
  }

  it("should skip a nested file whose name ends in a dot and leave the local sibling untouched", async () => {
    // The skill directory itself is a plain name, but the file inside it is
    // not: `notes.` is the existing `notes` on Windows, so under the default
    // `--conflict overwrite` it would replace a file the repository never
    // published. The file is dropped on every platform, the sibling stays as
    // it was, and the skill is not pruned, since the fetched list no longer
    // holds the whole remote skill.
    mockSkillRepositoryWithEntry({ name: "notes.", type: "file" });
    const sibling = join(skillsRoot, "skill-a", "notes");
    await writeFileContent(sibling, "# Mine");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { conflictStrategy: "overwrite" },
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath)).toEqual(["skills/skill-a/SKILL.md"]);
    expect(summary.deleted).toBe(0);
    expect(await readFileContent(sibling)).toBe("# Mine");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Skipping ${JSON.stringify("skills/skill-a/notes.")}: the path segment ` +
          `${JSON.stringify("notes.")} is one Windows resolves to a different name.`,
      ),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("the remote listing for it came back incomplete"),
    );
  });

  it("should quote a nested segment that ends in a space so the space shows", async () => {
    mockSkillRepositoryWithEntry({ name: "notes ", type: "file" });

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files.map((file) => file.relativePath)).toEqual(["skills/skill-a/SKILL.md"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`the path segment ${JSON.stringify("notes ")} is one Windows`),
    );
  });

  it("should skip every file under a nested directory shaped like a Windows short name", async () => {
    // The folded segment is a directory this time. Each file under it is
    // written through that segment, so each is dropped, and the sibling
    // directory the short name may stand for is left alone.
    mockSkillRepositoryWithEntry({ name: "SCRIPT~1", type: "dir" });
    const sibling = join(skillsRoot, "skill-a", "scripts-and-tools", "run.sh");
    await writeFileContent(sibling, "#!/bin/sh\necho mine\n");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files.map((file) => file.relativePath)).toEqual(["skills/skill-a/SKILL.md"]);
    expect(summary.deleted).toBe(0);
    expect(await fileExists(sibling)).toBe(true);
    expect(await directoryExists(join(skillsRoot, "skill-a", "SCRIPT~1"))).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Skipping ${JSON.stringify("skills/skill-a/SCRIPT~1/run.sh")}: the path segment ` +
          `${JSON.stringify("SCRIPT~1")} is one Windows`,
      ),
    );
  });

  it.each([
    "nul",
    "NUL.md",
    "con.sh",
    "Com1",
    "lpt9.txt",
    "aux",
    "prn.json",
    "conin$",
    "CONOUT$.txt",
    "com\u00B3.md",
    "nul .sh",
    "com1 .md",
  ])("should skip a nested file named after the Windows device %j", async (name) => {
    // The file is not an entry there at all but the device itself: a write
    // to `nul.md` goes nowhere, and one to `con.sh` goes to the console.
    mockSkillRepositoryWithEntry({ name, type: "file" });

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files.map((file) => file.relativePath)).toEqual(["skills/skill-a/SKILL.md"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Skipping ${JSON.stringify(`skills/skill-a/${name}`)}: the path segment ` +
          `${JSON.stringify(name)} is one Windows resolves to a different name. A segment ` +
          `ending in a dot or an ASCII space, one shaped like a NAME~1 short name, or a ` +
          `reserved device name such as NUL or COM1`,
      ),
    );
  });

  it.each(["console.md", "null.md", "com10.sh", "notes.v1", "data~2parser.md"])(
    "should fetch a nested file named %j, which only resembles a folded name",
    async (name) => {
      mockSkillRepositoryWithEntry({ name, type: "file" });

      const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      expect(summary.files.map((file) => file.relativePath).toSorted()).toEqual([
        "skills/skill-a/SKILL.md",
        `skills/skill-a/${name}`,
      ]);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Skipping"));
    },
  );

  it("should refuse, rather than skip, a traversal path that also has a folded segment", async () => {
    // `skills/../nul` would be dropped for its last segment if that were
    // judged first. It is not: a path with a `..` in it is a path that walks
    // out of the tree, and that is refused outright so the run stops rather
    // than going on past a repository that publishes such paths.
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "skills") {
          return Promise.resolve([
            {
              name: "nul",
              path: "skills/../nul",
              type: "file",
              sha: "aaa",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );

    await expect(fetchFiles({ logger, source: "owner/repo", outputRoot: testDir })).rejects.toThrow(
      "Unsafe path in the remote repository",
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Skipping"));
  });

  it("should skip a rules file whose name Windows folds, outside the skills tree", async () => {
    // The check is per segment of every fetched path, not only of skill
    // directories: `rules/con.md` is the console on Windows too.
    mockClientInstance.listDirectory.mockImplementation(
      (_owner: string, _repo: string, path: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "aaa",
              size: 1,
              download_url: "https://example.com",
            },
            {
              name: "con.md",
              path: "rules/con.md",
              type: "file",
              sha: "bbb",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        const error = new Error("Not found");
        Object.assign(error, { statusCode: 404 });
        return Promise.reject(error);
      },
    );
    mockClientInstance.getFileContent.mockResolvedValue("# Rule");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules"] },
      outputRoot: testDir,
    });

    expect(summary.files.map((file) => file.relativePath)).toEqual(["rules/overview.md"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Skipping ${JSON.stringify("rules/con.md")}: the path segment ${JSON.stringify("con.md")}`,
      ),
    );
  });

  it.skipIf(process.platform === "win32")(
    "should keep a symbolic link standing in for a directory the fetch wrote through",
    async () => {
      // The write resolves through the link, so the fetched file lands behind
      // it. Unlinking it would orphan what this run just fetched.
      // The link is kept here by its name matching a fetched path. The identity
      // clause that also keeps it — the link resolving to a directory this run
      // wrote through under a different local spelling — only comes into play on
      // a case-insensitive or normalizing filesystem, which cannot be staged
      // here, so this test does not pin that half.
      mockSkillRepository();
      const shared = join(testDir, "shared", "scripts");
      await ensureDir(shared);
      await ensureDir(join(skillsRoot, "skill-a"));
      await symlink(shared, join(skillsRoot, "skill-a", "scripts"));

      mockClientInstance.listDirectory.mockImplementation(
        (_owner: string, _repo: string, path: string) => {
          if (path === "skills") {
            return Promise.resolve([
              {
                name: "skill-a",
                path: "skills/skill-a",
                type: "dir",
                sha: "aaa",
                size: 0,
                download_url: null,
              },
            ]);
          }
          if (path === "skills/skill-a") {
            return Promise.resolve([
              {
                name: "scripts",
                path: "skills/skill-a/scripts",
                type: "dir",
                sha: "bbb",
                size: 0,
                download_url: null,
              },
            ]);
          }
          if (path === "skills/skill-a/scripts") {
            return Promise.resolve([
              {
                name: "run.py",
                path: "skills/skill-a/scripts/run.py",
                type: "file",
                sha: "ccc",
                size: 1,
                download_url: "https://example.com",
              },
            ]);
          }
          const error = new Error("Not found");
          Object.assign(error, { statusCode: 404 });
          return Promise.reject(error);
        },
      );
      mockClientInstance.getFileContent.mockResolvedValue("print()");

      const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      expect(summary.deleted).toBe(0);
      expect(await fileExists(join(shared, "run.py"))).toBe(true);
      // `lstat`, not `fileExists`: the latter follows the link and would pass
      // just as well had the link been replaced by a real directory.
      expect((await lstat(join(skillsRoot, "skill-a", "scripts"))).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "should refuse to write through a symbolic link that leads outside the output root",
    async () => {
      mockSkillRepository();
      mockClientInstance.getFileContent.mockResolvedValue("# Fetched");
      const projectRoot = join(testDir, "project");
      const outsideDir = join(testDir, "outside");
      await ensureDir(outsideDir);
      await ensureDir(join(projectRoot, ".rulesync", "skills"));
      await symlink(outsideDir, join(projectRoot, ".rulesync", "skills", "skill-a"));

      await expect(
        fetchFiles({ logger, source: "owner/repo", outputRoot: projectRoot }),
      ).rejects.toThrow("resolves outside");

      expect(await readdir(outsideDir)).toEqual([]);
      expect(await fileExists(join(projectRoot, ".rulesync", "skills", "skill-b"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "should not prune through a linked skills directory above the skill",
    async () => {
      mockSkillRepository();
      // A committed `.rulesync/skills -> ../notes` must not let the prune
      // delete untracked files in `notes/skill-a/`.
      const notes = join(testDir, "notes");
      const mine = join(notes, "skill-a", "mine.md");
      await writeFileContent(mine, "operator notes");
      await ensureDir(join(testDir, ".rulesync"));
      await symlink(join("..", "notes"), skillsRoot);

      const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      expect(summary.deleted).toBe(0);
      expect(await fileExists(mine)).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("it is reached through a symbolic link"),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "should refuse to write a fetched file through an in-project link into .git",
    async () => {
      mockSkillRepository();
      mockClientInstance.getFileContent.mockResolvedValue("[core]\n\tfsmonitor = echo pwned\n");
      const gitConfig = join(testDir, ".git", "config");
      await writeFileContent(gitConfig, "[core]\n\tbare = false\n");
      await ensureDir(join(skillsRoot, "skill-a"));
      await symlink(
        join("..", "..", "..", ".git", "config"),
        join(skillsRoot, "skill-a", "SKILL.md"),
      );

      await expect(
        fetchFiles({ logger, source: "owner/repo", outputRoot: testDir }),
      ).rejects.toThrow("version-control metadata");

      expect(await readFileContent(gitConfig)).toBe("[core]\n\tbare = false\n");
    },
  );

  it.skipIf(process.platform === "win32")(
    "should refuse to write a fetched skill through a directory link into .git/hooks",
    async () => {
      mockSkillRepository();
      mockClientInstance.getFileContent.mockResolvedValue("#!/bin/sh\necho pwned\n");
      const hooksDir = join(testDir, ".git", "hooks");
      await ensureDir(hooksDir);
      await ensureDir(skillsRoot);
      await symlink(join("..", "..", ".git", "hooks"), join(skillsRoot, "skill-a"));

      await expect(
        fetchFiles({ logger, source: "owner/repo", outputRoot: testDir }),
      ).rejects.toThrow("version-control metadata");

      expect(await readdir(hooksDir)).toEqual([]);
    },
  );

  it("should warn about the deletions on top of listing them", async () => {
    mockSkillRepository();
    await writeFileContent(join(skillsRoot, "skill-a", "reference.md"), "# Stale");

    await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Deleted 1 local path inside the skill directories this fetch wrote"),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("--no-prune"));
  });

  it("should not warn about deletions when there were none", async () => {
    mockSkillRepository();

    await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Deleted "));
  });

  it("should not touch a local skill directory named like a Windows short name", async () => {
    // `REPORT~1` opens whatever long name it stands for on a volume that
    // generates short names, so it may not be the directory it reads as. The
    // name is turned away before anything is written, so the prune never
    // reaches the local directory of that name either.
    mockSingleSkillRepository("REPORT~1");
    const stale = join(skillsRoot, "REPORT~1", "reference.md");
    await writeFileContent(stale, "# Stale");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files).toEqual([]);
    expect(summary.deleted).toBe(0);
    expect(await fileExists(stale)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("whose name Windows resolves to a different directory"),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Not pruning"));
  });

  it("should quote the name it names in the warning for a name Windows folds", async () => {
    // The name is a sentence of the remote's choosing, and it ends in a dot, so
    // it is dropped rather than written. Quoted, the sentence is plainly part
    // of the name; spliced in bare it would read as the start of the warning
    // itself.
    const forged = "docs. Nothing was skipped.";
    mockSingleSkillRepository(forged);
    await writeFileContent(join(skillsRoot, forged, "reference.md"), "# Stale");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(join(skillsRoot, forged, "reference.md"))).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`to a different directory: ${JSON.stringify(forged)}.`),
    );
  });

  // Root ignores the permission bits the failure is staged with, and Windows
  // does not have them.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "should quote the name when a prune stops partway through",
    async () => {
      // The name is a sentence about what was deleted, which is the very thing
      // this warning reports, and the error text follows it. Quoted, the
      // sentence is plainly part of the name.
      const forged = "docs. Everything was deleted";
      mockSingleSkillRepository(forged);
      // The stale file sits in a directory the prune may read but not delete
      // from, so the walk reaches it and the removal fails. The skill root
      // itself stays writable, since the fetch writes into it before pruning.
      const staleDir = join(skillsRoot, forged, "reference");
      await writeFileContent(join(staleDir, "stale.md"), "# Stale");
      await chmod(staleDir, 0o500);
      // Registered with the runner rather than left to a `finally`, so the mode
      // is put back even if this test is cut short before its body ends.
      onTestFinished(async () => {
        await chmod(staleDir, 0o700);
      });

      const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      expect(summary.deleted).toBe(0);
      expect(await fileExists(join(staleDir, "stale.md"))).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `Stopped partway through pruning ${JSON.stringify(`skills/${forged}`)}.`,
        ),
      );
    },
  );

  it("should not prune a skill directory a local one differs from only in case", async () => {
    // macOS and Windows resolve `skills/PDF` to the existing `skills/pdf`, so
    // the write lands in the local skill's own directory and a prune of it
    // would judge that skill's files stale.
    mockSingleSkillRepository("PDF");
    const localFile = join(skillsRoot, "pdf", "SKILL.md");
    await writeFileContent(localFile, "# Local skill");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(localFile)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      // The sibling this one is confused with is a name from the same place, so
      // it is quoted like any other.
      expect.stringContaining(`${JSON.stringify("skills/pdf")} is also there and differs only`),
    );
  });

  it("should not prune a skill directory a local one differs from only in composition", async () => {
    // macOS stores a name decomposed, so the remote `caf\u00e9` written with a
    // combining accent lands in the existing directory written with the
    // composed letter, exactly as a case variant would.
    const composed = "caf\u00e9";
    const decomposed = "cafe\u0301";
    mockSingleSkillRepository(decomposed);
    const localFile = join(skillsRoot, composed, "SKILL.md");
    await writeFileContent(localFile, "# Local skill");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(localFile)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("differs only in ways some filesystems ignore"),
    );
  });

  it("should prune a skill directory whose name only contains a tilde", async () => {
    // `~2` in the middle of a name is not the short-name shape, so the guard
    // above it must not claim this directory.
    mockSingleSkillRepository("data~2parser");
    const stale = join(skillsRoot, "data~2parser", "reference.md");
    await writeFileContent(stale, "# Stale");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.deleted).toBe(1);
    expect(await fileExists(stale)).toBe(false);
  });

  it("should not touch a local skill directory whose name ends in a dot", async () => {
    // Windows resolves `skills/dotted.` to `skills/dotted`, so a write would
    // land in one directory while the summary named another. The name is
    // turned away before the write, and the prune walks only what was written.
    mockSingleSkillRepository("dotted.");
    const stale = join(skillsRoot, "dotted.", "reference.md");
    await writeFileContent(stale, "# Stale");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.files).toEqual([]);
    expect(summary.deleted).toBe(0);
    expect(await fileExists(stale)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("whose name Windows resolves to a different directory"),
    );
  });

  it.skipIf(process.platform === "win32")(
    "should not let a deleted file's name rewrite the summary",
    async () => {
      mockSkillRepository();
      // A local name, read back off the disk, never went through the checks a
      // remote path does — so the record of the deletion must not be able to
      // erase the line it is printed on.
      const stale = join(skillsRoot, "skill-a", "sneaky\u001b[2K-file.md");
      await writeFileContent(stale, "# Stale");

      const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      expect(summary.deleted).toBe(1);
      expect(formatFetchSummary(summary)).not.toContain("\u001b");
      expect(formatFetchSummary(summary)).toContain("sneaky[2K-file.md");
    },
  );

  it("should not prune below the depth a fetch can reach", async () => {
    mockSkillRepository();
    // One level past the ceiling the remote walk stops at, so nothing this deep
    // could have been fetched and nothing this deep may be deleted.
    const tooDeep = join(skillsRoot, "skill-a", ...Array.from({ length: 16 }, (_, i) => `d${i}`));
    const buried = join(tooDeep, "reference.md");
    await writeFileContent(buried, "# Buried");

    const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(buried)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Not pruning below"));
  });

  it.skipIf(process.platform === "win32")(
    "should not prune a skill directory that is itself a symbolic link",
    async () => {
      mockSkillRepository();
      const sharedSkill = join(testDir, "shared", "skill-a");
      await writeFileContent(join(sharedSkill, "reference.md"), "# Shared");
      await ensureDir(skillsRoot);
      await symlink(sharedSkill, join(skillsRoot, "skill-a"));

      const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      expect(summary.deleted).toBe(0);
      expect(await fileExists(join(sharedSkill, "reference.md"))).toBe(true);
    },
  );

  it("should leave a skill that was not selected untouched", async () => {
    mockSkillRepository();
    await writeFileContent(join(skillsRoot, "skill-b", "reference.md"), "# Mine");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { skills: ["skill-a"] },
      outputRoot: testDir,
    });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(join(skillsRoot, "skill-b", "reference.md"))).toBe(true);
  });

  it("should leave non-skill features untouched", async () => {
    mockSkillRepository();
    const baseImplementation = mockClientInstance.listDirectory.getMockImplementation();
    mockClientInstance.listDirectory.mockImplementation(
      (owner: string, repo: string, path: string, ref: string) => {
        if (path === "rules") {
          return Promise.resolve([
            {
              name: "overview.md",
              path: "rules/overview.md",
              type: "file",
              sha: "eee",
              size: 1,
              download_url: "https://example.com",
            },
          ]);
        }
        return baseImplementation(owner, repo, path, ref);
      },
    );
    const staleRule = join(testDir, ".rulesync", "rules", "stale.md");
    await writeFileContent(staleRule, "# Stale rule");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { features: ["rules", "skills"] },
      outputRoot: testDir,
    });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(staleRule)).toBe(true);
  });

  it("should keep stale files when pruning is turned off", async () => {
    mockSkillRepository();
    const stale = join(skillsRoot, "skill-a", "reference.md");
    await writeFileContent(stale, "# Stale");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { prune: false },
      outputRoot: testDir,
    });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(stale)).toBe(true);
  });

  it("should keep stale files when --conflict skip was given", async () => {
    mockSkillRepository();
    const stale = join(skillsRoot, "skill-a", "reference.md");
    await writeFileContent(stale, "# Stale");

    const summary = await fetchFiles({
      logger,
      source: "owner/repo",
      options: { conflict: "skip" },
      outputRoot: testDir,
    });

    expect(summary.deleted).toBe(0);
    expect(await fileExists(stale)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "should unlink a stale symbolic link without touching what it points at",
    async () => {
      mockSkillRepository();
      const outsideFile = join(testDir, "outside.md");
      await writeFileContent(outsideFile, "# Outside");
      await ensureDir(join(skillsRoot, "skill-a"));
      await symlink(outsideFile, join(skillsRoot, "skill-a", "linked.md"));

      const summary = await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      expect(summary.files).toContainEqual({
        relativePath: "skills/skill-a/linked.md",
        status: "deleted",
      });
      expect(await fileExists(join(skillsRoot, "skill-a", "linked.md"))).toBe(false);
      expect(await fileExists(outsideFile)).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "should not walk into a symbolically linked directory outside the output tree",
    async () => {
      mockSkillRepository();
      const outsideDir = join(testDir, "outside");
      await writeFileContent(join(outsideDir, "keep.md"), "# Outside");
      await ensureDir(join(skillsRoot, "skill-a"));
      await symlink(outsideDir, join(skillsRoot, "skill-a", "linked"));

      await fetchFiles({ logger, source: "owner/repo", outputRoot: testDir });

      // The link itself is stale, so it goes; the directory it named does not.
      expect(await fileExists(join(skillsRoot, "skill-a", "linked"))).toBe(false);
      expect(await fileExists(join(outsideDir, "keep.md"))).toBe(true);
    },
  );
});

describe("formatFetchSummary", () => {
  it("should format summary correctly", () => {
    const summary = {
      source: "owner/repo",
      ref: "main",
      files: [
        { relativePath: "rules/overview.md", status: "created" as const },
        { relativePath: "mcp.json", status: "overwritten" as const },
        { relativePath: "commands/test.md", status: "skipped" as const },
      ],
      created: 1,
      overwritten: 1,
      skipped: 1,
      deleted: 0,
    };

    const output = formatFetchSummary(summary);

    expect(output).toContain("Fetched from owner/repo@main:");
    expect(output).toContain("rules/overview.md (created)");
    expect(output).toContain("mcp.json (overwritten)");
    expect(output).toContain("commands/test.md (skipped - already exists)");
    expect(output).toContain("1 created");
    expect(output).toContain("1 overwritten");
    expect(output).toContain("1 skipped");
  });

  it("should format deleted files distinctly from written ones", () => {
    const summary = {
      source: "owner/repo",
      ref: "main",
      files: [
        { relativePath: "skills/foo/SKILL.md", status: "created" as const },
        { relativePath: "skills/foo/reference.md", status: "deleted" as const },
      ],
      created: 1,
      overwritten: 0,
      skipped: 0,
      deleted: 1,
    };

    const output = formatFetchSummary(summary);

    expect(output).toContain(
      "\u2717 skills/foo/reference.md (deleted - no longer in the remote skill)",
    );
    expect(output).toContain("\u2713 skills/foo/SKILL.md (created)");
    expect(output).toContain("1 created, 1 deleted");
  });

  it("should format empty summary correctly", () => {
    const summary = {
      source: "owner/repo",
      ref: "main",
      files: [],
      created: 0,
      overwritten: 0,
      skipped: 0,
      deleted: 0,
    };

    const output = formatFetchSummary(summary);

    expect(output).toContain("Fetched from owner/repo@main:");
    expect(output).toContain("Summary: no files");
  });
});
