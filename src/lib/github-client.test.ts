import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { GitHubClient, GitHubClientError, logGitHubAuthHints } from "./github-client.js";

const logger = createMockLogger();

describe("GitHubClient", () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    delete process.env["GITHUB_TOKEN"];
    delete process.env["GH_TOKEN"];
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe("resolveToken", () => {
    it("should return explicit token when provided", () => {
      process.env["GITHUB_TOKEN"] = "env-token";
      const token = GitHubClient.resolveToken("explicit-token");
      expect(token).toBe("explicit-token");
    });

    it("should return GITHUB_TOKEN from environment", () => {
      process.env["GITHUB_TOKEN"] = "github-token";
      const token = GitHubClient.resolveToken();
      expect(token).toBe("github-token");
    });

    it("should return GH_TOKEN from environment when GITHUB_TOKEN is not set", () => {
      process.env["GH_TOKEN"] = "gh-token";
      const token = GitHubClient.resolveToken();
      expect(token).toBe("gh-token");
    });

    it("should prefer GITHUB_TOKEN over GH_TOKEN", () => {
      process.env["GITHUB_TOKEN"] = "github-token";
      process.env["GH_TOKEN"] = "gh-token";
      const token = GitHubClient.resolveToken();
      expect(token).toBe("github-token");
    });

    it("should return undefined when no token is available", () => {
      const token = GitHubClient.resolveToken();
      expect(token).toBeUndefined();
    });
  });

  describe("constructor", () => {
    it("should accept HTTPS base URL", () => {
      expect(() => {
        new GitHubClient({ baseUrl: "https://github.example.com/api" });
      }).not.toThrow();
    });

    it("should reject HTTP base URL", () => {
      expect(() => {
        new GitHubClient({ baseUrl: "http://github.example.com/api" });
      }).toThrow("GitHub API base URL must use HTTPS");
    });

    it("should use default HTTPS URL when not specified", () => {
      expect(() => {
        new GitHubClient({});
      }).not.toThrow();
    });
  });

  describe("getDefaultBranch", () => {
    it("should return the default branch from repository info", async () => {
      const mockFetch = vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ default_branch: "main", private: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const branch = await client.getDefaultBranch("owner", "repo");

      expect(branch).toBe("main");
      // Verify the correct URL is called
      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/repo",
        expect.anything(),
      );
    });

    it("should throw GitHubClientError on 404", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Not Found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();

      await expect(client.getDefaultBranch("owner", "nonexistent")).rejects.toThrow(
        GitHubClientError,
      );
    });
  });

  describe("compareCommits", () => {
    it("should return the comparison status", async () => {
      const mockFetch = vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "ahead", commits: [], files: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const status = await client.compareCommits({
        owner: "owner",
        repo: "repo",
        base: "a".repeat(40),
        head: "v1.0.0",
      });

      expect(status).toBe("ahead");
      expect(mockFetch).toHaveBeenCalledWith(
        `https://api.github.com/repos/owner/repo/compare/${"a".repeat(40)}...v1.0.0?per_page=1`,
        expect.anything(),
      );
    });

    it("should throw GitHubClientError on 404", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Not Found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();

      await expect(
        client.compareCommits({ owner: "owner", repo: "repo", base: "x", head: "y" }),
      ).rejects.toThrow(GitHubClientError);
    });
  });

  describe("getRefCommitSha", () => {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    it("looks up the exact ref and returns the commit it points to", async () => {
      const mockFetch = vi
        .spyOn(global, "fetch")
        .mockResolvedValueOnce(
          json({ ref: "refs/heads/feat/x", object: { type: "commit", sha: "a".repeat(40) } }),
        );

      const client = new GitHubClient();
      const sha = await client.getRefCommitSha({
        owner: "owner",
        repo: "repo",
        ref: "heads/feat/x",
      });

      expect(sha).toBe("a".repeat(40));
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/repo/git/ref/heads%2Ffeat%2Fx",
        expect.anything(),
      );
    });

    it("peels an annotated tag to its commit", async () => {
      const mockFetch = vi
        .spyOn(global, "fetch")
        .mockResolvedValueOnce(
          json({ ref: "refs/tags/v1", object: { type: "tag", sha: "t".repeat(40) } }),
        )
        .mockResolvedValueOnce(json({ object: { type: "commit", sha: "c".repeat(40) } }));

      const client = new GitHubClient();
      const sha = await client.getRefCommitSha({ owner: "owner", repo: "repo", ref: "tags/v1" });

      expect(sha).toBe("c".repeat(40));
      expect(mockFetch).toHaveBeenLastCalledWith(
        `https://api.github.com/repos/owner/repo/git/tags/${"t".repeat(40)}`,
        expect.anything(),
      );
    });

    it("returns undefined when the repository has no such ref", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(json({ message: "Not Found" }, 404));

      const client = new GitHubClient();

      await expect(
        client.getRefCommitSha({ owner: "owner", repo: "repo", ref: "heads/gone" }),
      ).resolves.toBeUndefined();
    });

    it("throws for a ref that does not point to a commit, and for other errors", async () => {
      vi.spyOn(global, "fetch")
        .mockResolvedValueOnce(
          json({ ref: "refs/tags/tree", object: { type: "tree", sha: "d".repeat(40) } }),
        )
        .mockResolvedValueOnce(json({ message: "Server Error" }, 500));

      const client = new GitHubClient();

      await expect(
        client.getRefCommitSha({ owner: "owner", repo: "repo", ref: "tags/tree" }),
      ).rejects.toThrow("tags/tree does not point to a commit (tree)");
      await expect(
        client.getRefCommitSha({ owner: "owner", repo: "repo", ref: "heads/main" }),
      ).rejects.toThrow(GitHubClientError);
    });
  });

  describe("listExecutablePaths", () => {
    it("should return the blobs git records as executable", async () => {
      const mockTree = {
        sha: "root",
        url: "https://example.com",
        truncated: false,
        tree: [
          { path: "skills/demo/SKILL.md", mode: "100644", type: "blob", sha: "a", size: 1 },
          { path: "skills/demo/scripts/run.sh", mode: "100755", type: "blob", sha: "b", size: 1 },
          { path: "skills/demo/scripts", mode: "040000", type: "tree", sha: "c" },
          { path: "skills/demo/link", mode: "120000", type: "blob", sha: "d", size: 1 },
        ],
      };
      const mockFetch = vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify(mockTree), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const result = await client.listExecutablePaths("owner", "repo", "main");

      expect([...result.paths]).toEqual(["skills/demo/scripts/run.sh"]);
      expect([...result.symlinkPaths]).toEqual(["skills/demo/link"]);
      expect(result.truncated).toBe(false);
      // Without `recursive` the API lists the root only, and a script under
      // `scripts/` would never be found while every assertion above still held.
      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/repo/git/trees/main?recursive=1",
        expect.anything(),
      );
    });

    it("should pass the API's truncation flag through", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ sha: "root", url: "u", truncated: true, tree: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const result = await client.listExecutablePaths("owner", "repo", "main");

      expect(result.paths.size).toBe(0);
      expect(result.truncated).toBe(true);
    });
  });

  describe("listDirectory", () => {
    it("should return directory contents", async () => {
      const mockContents = [
        {
          name: "file1.md",
          path: "rules/file1.md",
          sha: "abc",
          size: 100,
          type: "file",
          download_url: "https://example.com",
        },
        {
          name: "subdir",
          path: "rules/subdir",
          sha: "def",
          size: 0,
          type: "dir",
          download_url: null,
        },
      ];

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify(mockContents), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const entries = await client.listDirectory("owner", "repo", "rules", "main");

      expect(entries).toHaveLength(2);
      expect(entries[0]?.name).toBe("file1.md");
      expect(entries[1]?.type).toBe("dir");
    });

    it("should report a listing the API capped", async () => {
      // The API caps a directory listing at 1,000 entries and says nothing
      // about the ones it left out, so a full page is the only sign of it.
      const mockContents = Array.from({ length: 1000 }, (_, index) => ({
        name: `file${index}.md`,
        path: `rules/file${index}.md`,
        sha: "abc",
        size: 100,
        type: "file",
        download_url: "https://example.com",
      }));

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify(mockContents), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const onIncompleteListing = vi.fn();
      const client = new GitHubClient();
      const entries = await client.listDirectory("owner", "repo", "rules", "main", {
        onIncompleteListing,
      });

      expect(entries).toHaveLength(1000);
      expect(onIncompleteListing).toHaveBeenCalledTimes(1);
    });

    it("should report a listing an unparsable entry was dropped from", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              name: "file1.md",
              path: "rules/file1.md",
              sha: "abc",
              size: 100,
              type: "file",
              download_url: "https://example.com",
            },
            { name: "mystery", path: "rules/mystery", type: 42 },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      const onIncompleteListing = vi.fn();
      const client = new GitHubClient();
      const entries = await client.listDirectory("owner", "repo", "rules", "main", {
        onIncompleteListing,
      });

      expect(entries).toHaveLength(1);
      expect(onIncompleteListing).toHaveBeenCalledTimes(1);
    });

    it("should not report a listing that came back whole", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              name: "file1.md",
              path: "rules/file1.md",
              sha: "abc",
              size: 100,
              type: "file",
              download_url: "https://example.com",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      const onIncompleteListing = vi.fn();
      const client = new GitHubClient();
      await client.listDirectory("owner", "repo", "rules", "main", { onIncompleteListing });

      expect(onIncompleteListing).not.toHaveBeenCalled();
    });

    it("should throw error when path is a file", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ name: "file.md", type: "file" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();

      await expect(client.listDirectory("owner", "repo", "file.md")).rejects.toThrow(
        'Path "file.md" is not a directory',
      );
    });

    it("should include ref in query parameter", async () => {
      const mockFetch = vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      await client.listDirectory("owner", "repo", "path", "feature-branch");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/repo/contents/path?ref=feature-branch",
        expect.anything(),
      );
    });
  });

  describe("getFileBuffer", () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);

    it.each(["application/octet-stream", "image/png", "text/plain"])(
      "preserves bytes served as %s",
      async (contentType) => {
        vi.spyOn(global, "fetch").mockResolvedValueOnce(
          new Response(bytes, { headers: { "Content-Type": contentType } }),
        );
        const client = new GitHubClient();
        expect(
          await client.getFileBuffer({
            owner: "owner",
            repo: "repo",
            file: { path: "logo.png", size: bytes.length },
          }),
        ).toEqual(bytes);
      },
    );

    it("keeps a raw JSON asset byte for byte", async () => {
      const asset = Buffer.from('{ "type": "file", "encoding": "base64", "content": "Zg==" }\n');
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(asset, { headers: { "Content-Type": "application/json" } }),
      );
      const client = new GitHubClient();
      expect(
        await client.getFileBuffer({
          owner: "owner",
          repo: "repo",
          file: { path: "asset.json", size: asset.length },
        }),
      ).toEqual(asset);
    });

    it.each([
      ["a partial raw response", new Response(bytes.subarray(0, 3))],
      [
        "metadata without file contents",
        Response.json({ type: "file", encoding: "none", content: "" }),
      ],
      [
        "a partial base64 response",
        Response.json({ type: "file", encoding: "base64", content: "Zg==" }),
      ],
    ] as const)("rejects %s instead of installing the wrong bytes", async (_, response) => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(response);
      const client = new GitHubClient();
      await expect(
        client.getFileBuffer({
          owner: "owner",
          repo: "repo",
          file: { path: "logo.png", size: bytes.length },
        }),
      ).rejects.toThrow("Unexpected file size");
    });

    it("decodes the base64 contents response without converting it to text", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        Response.json({ type: "file", encoding: "base64", content: bytes.toString("base64") }),
      );
      const client = new GitHubClient();
      expect(
        await client.getFileBuffer({
          owner: "owner",
          repo: "repo",
          file: { path: "logo.png", size: bytes.length },
        }),
      ).toEqual(bytes);
    });
  });

  describe("getFileContent", () => {
    it("should return raw file content", async () => {
      const fileContent = "# Hello World\n\nThis is a test file.";
      const mockFetch = vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(fileContent, {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      );

      const client = new GitHubClient();
      const content = await client.getFileContent("owner", "repo", "README.md");

      expect(content).toBe(fileContent);
      // Verify the correct URL is called
      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/repo/contents/README.md",
        expect.anything(),
      );
    });
  });

  describe("getFileContent without a file in the response", () => {
    it.each([
      [204, undefined, "Unexpected response format for file content"],
      [304, undefined, "GitHub API error: Not modified"],
      [302, "moved", "GitHub API error: moved"],
    ])("fails on %i", async (status, body, message) => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response(body, { status }));

      const error = await new GitHubClient()
        .getFileContent("owner", "repo", "SKILL.md")
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(GitHubClientError);
      expect(String(error)).toContain(message);
    });
  });

  describe("validateRepository", () => {
    it("should return true for existing repository", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ default_branch: "main", private: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const isValid = await client.validateRepository("owner", "repo");

      expect(isValid).toBe(true);
    });

    it("should return false for non-existent repository", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Not Found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const isValid = await client.validateRepository("owner", "nonexistent");

      expect(isValid).toBe(false);
    });
  });

  describe("values that would change the endpoint", () => {
    it("refuses dot segments before a request is sent", async () => {
      const mockFetch = vi.spyOn(global, "fetch");
      const client = new GitHubClient({ token: "my-token" });
      const refused = (name: string) => `The ${name} ".." cannot be used in a GitHub API request`;

      await expect(client.getRepoInfo("..", "user")).rejects.toThrow(refused("owner"));
      await expect(client.getRepoInfo("owner", "..")).rejects.toThrow(refused("repository"));
      await expect(client.resolveRefToSha("owner", "repo", "..")).rejects.toThrow(refused("ref"));
      await expect(client.getFileInfo("owner", "repo", "..")).rejects.toThrow(refused("path"));
      await expect(client.getReleaseByTag({ owner: "o", repo: "r", tag: ".." })).rejects.toThrow(
        refused("tag"),
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each(["", "."])("lists the root of the repository for the path %j", async (path) => {
      const mockFetch = vi.spyOn(global, "fetch").mockResolvedValueOnce(Response.json([]));

      await expect(new GitHubClient().listDirectory("owner", "repo", path)).resolves.toEqual([]);
      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/repo/contents",
        expect.anything(),
      );
    });
  });

  describe("response validation", () => {
    it.each<[string, (client: GitHubClient) => Promise<unknown>]>([
      ["repository info", (client) => client.getRepoInfo("o", "r")],
      ["tree", (client) => client.listExecutablePaths("o", "r", "main")],
      ["commit", (client) => client.resolveRefToSha("o", "r", "main")],
      ["Git object", (client) => client.getRefCommitSha({ owner: "o", repo: "r", ref: "tags/v" })],
      [
        "comparison",
        (client) => client.compareCommits({ owner: "o", repo: "r", base: "a", head: "b" }),
      ],
      ["release info", (client) => client.getLatestRelease("o", "r")],
      ["release list", (client) => client.listReleases({ owner: "o", repo: "r" })],
    ])("rejects an unexpected %s response", async (name, call) => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(Response.json({}));

      const error = await call(new GitHubClient()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(GitHubClientError);
      expect(String(error)).toContain(`Invalid ${name} response`);
    });
  });

  describe("authentication", () => {
    it("should include authorization header when token is provided", async () => {
      const mockFetch = vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ default_branch: "main", private: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient({ token: "my-token" });
      await client.getDefaultBranch("owner", "repo");

      // Verify authorization header is included
      const calledHeaders = mockFetch.mock.calls[0]?.[1]?.headers as Record<string, string>;
      expect(calledHeaders["authorization"]).toBe("token my-token");
    });

    it("should not show the token when the client is printed", () => {
      const client = new GitHubClient({ token: "my-token" });

      expect(inspect(client, { showHidden: true, depth: null })).not.toContain("my-token");
    });

    it("should not include Authorization header when no token is provided", async () => {
      const mockFetch = vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ default_branch: "main", private: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      await client.getDefaultBranch("owner", "repo");

      const calledHeaders = mockFetch.mock.calls[0]?.[1]?.headers as Record<string, string>;
      expect(calledHeaders["authorization"]).toBeUndefined();
    });
  });

  describe("error handling", () => {
    it("should handle 401 authentication error", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Bad credentials" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();

      await expect(client.getDefaultBranch("owner", "repo")).rejects.toThrow(
        /Authentication failed/,
      );
    });

    it("should handle 403 rate limit error", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();

      await expect(client.getDefaultBranch("owner", "repo")).rejects.toThrow(/rate limit/);
    });

    it("should handle 403 permission error", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Repository access blocked" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();

      await expect(client.getDefaultBranch("owner", "repo")).rejects.toThrow(/Access forbidden/);
    });
  });

  describe("getFileInfo", () => {
    it("should return file info for existing file", async () => {
      const fileInfo = {
        name: "test.md",
        path: "rules/test.md",
        sha: "abc123",
        size: 100,
        type: "file",
        download_url: "https://example.com",
      };

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify(fileInfo), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const result = await client.getFileInfo("owner", "repo", "rules/test.md");

      expect(result).toEqual(fileInfo);
    });

    it("should return null for directory path", async () => {
      // Directory returns array, not object
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify([{ name: "file.md" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const result = await client.getFileInfo("owner", "repo", "rules");

      expect(result).toBeNull();
    });

    it("should return null for non-existent file", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Not Found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();
      const result = await client.getFileInfo("owner", "repo", "nonexistent.md");

      expect(result).toBeNull();
    });

    it("should throw error for file exceeding size limit", async () => {
      const fileInfo = {
        name: "large.bin",
        path: "large.bin",
        sha: "abc123",
        size: 11 * 1024 * 1024, // 11MB, exceeds 10MB limit
        type: "file",
        download_url: "https://example.com",
      };

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify(fileInfo), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();

      await expect(client.getFileInfo("owner", "repo", "large.bin")).rejects.toThrow(
        /exceeds maximum size limit/,
      );
    });

    it("should strip control characters from the path it reports as oversized", async () => {
      const path = "large\u001b[2K.bin";
      const fileInfo = {
        name: path,
        path,
        sha: "abc123",
        size: 11 * 1024 * 1024,
        type: "file",
        download_url: "https://example.com",
      };

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify(fileInfo), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const client = new GitHubClient();

      // The path is the remote repository's to choose and this message is read
      // in a terminal, so an escape sequence in it must not survive.
      await expect(client.getFileInfo("owner", "repo", path)).rejects.toThrow(
        /"large\[2K\.bin" exceeds maximum size limit/,
      );
    });
  });
});

describe("logGitHubAuthHints", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(logger.error).mockImplementation(() => {});
    vi.mocked(logger.info).mockImplementation(() => {});
  });

  it("should log error message and auth tips for 401", () => {
    logGitHubAuthHints({ logger, error: new GitHubClientError("Authentication failed", 401) });

    expect(logger.error).toHaveBeenCalledWith("GitHub API Error: Authentication failed");
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("GITHUB_TOKEN or GH_TOKEN"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("gh auth token"));
  });

  it("should log error message and auth tips for 403", () => {
    logGitHubAuthHints({ logger, error: new GitHubClientError("Rate limit exceeded", 403) });

    expect(logger.error).toHaveBeenCalledWith("GitHub API Error: Rate limit exceeded");
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("GITHUB_TOKEN or GH_TOKEN"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("gh auth token"));
  });

  it("should log only error message for non-auth errors", () => {
    logGitHubAuthHints({ logger, error: new GitHubClientError("Not found", 404) });

    expect(logger.error).toHaveBeenCalledWith("GitHub API Error: Not found");
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("should log only error message when statusCode is undefined", () => {
    logGitHubAuthHints({ logger, error: new GitHubClientError("Unknown error") });

    expect(logger.error).toHaveBeenCalledWith("GitHub API Error: Unknown error");
    expect(logger.info).not.toHaveBeenCalled();
  });
});
