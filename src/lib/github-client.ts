// cspell:ignore basehead -- the parameter name of Octokit's compareCommitsWithBasehead
import { RequestError } from "@octokit/request-error";
import { Octokit } from "@octokit/rest";

import { MAX_FILE_SIZE, MAX_FILE_SIZE_MB } from "../constants/rulesync-paths.js";
import type {
  GitHubApiError,
  GitHubClientConfig,
  GitHubFileEntry,
  GitHubRelease,
  GitHubRepoInfo,
} from "../types/fetch.js";
import {
  GitHubFileEntrySchema,
  GitHubReleaseSchema,
  GitHubRepoInfoSchema,
} from "../types/fetch.js";
import { quoteForLog, stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import type { Logger } from "../utils/logger.js";

/**
 * GitHub's Contents API returns at most 1,000 entries for a directory and says
 * nothing about the ones it left out.
 * https://docs.github.com/en/rest/repos/contents#get-repository-content
 */
const GITHUB_CONTENTS_DIRECTORY_LIMIT = 1000;

/** How many annotated tags `getRefCommitSha` follows before giving up. */
const MAX_TAG_PEEL_DEPTH = 8;

/**
 * Error class for GitHub API errors
 */
export class GitHubClientError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly apiError?: GitHubApiError,
  ) {
    super(message);
    this.name = "GitHubClientError";
  }
}

/**
 * Log GitHub auth error hints for 401/403 responses.
 */
export function logGitHubAuthHints(params: { error: GitHubClientError; logger: Logger }): void {
  const { error, logger } = params;
  logger.error(`GitHub API Error: ${error.message}`);
  if (error.statusCode === 401 || error.statusCode === 403) {
    logger.info(
      "Tip: Set GITHUB_TOKEN or GH_TOKEN environment variable for private repositories or better rate limits.",
    );
    logger.info(
      "Tip: If you use GitHub CLI, you can use `GITHUB_TOKEN=$(gh auth token) rulesync fetch ...`",
    );
  }
}

/**
 * Client for interacting with GitHub API using Octokit SDK
 */
export class GitHubClient {
  private readonly octokit: Octokit;
  private readonly hasToken: boolean;

  constructor(config: GitHubClientConfig = {}) {
    // Validate custom baseUrl uses HTTPS to prevent token exposure
    if (config.baseUrl && !config.baseUrl.startsWith("https://")) {
      throw new GitHubClientError("GitHub API base URL must use HTTPS");
    }

    this.hasToken = !!config.token;
    this.octokit = new Octokit({
      auth: config.token,
      baseUrl: config.baseUrl,
    });
  }

  /**
   * Get authentication token from various sources
   */
  static resolveToken(explicitToken?: string): string | undefined {
    if (explicitToken) {
      return explicitToken;
    }
    return process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"];
  }

  /**
   * Get the default branch of a repository
   */
  async getDefaultBranch(owner: string, repo: string): Promise<string> {
    const repoInfo = await this.getRepoInfo(owner, repo);
    return repoInfo.default_branch;
  }

  /**
   * Get repository information
   */
  async getRepoInfo(owner: string, repo: string): Promise<GitHubRepoInfo> {
    try {
      const { data } = await this.octokit.repos.get({ owner, repo });
      const parsed = GitHubRepoInfoSchema.safeParse(data);
      if (!parsed.success) {
        throw new GitHubClientError(
          `Invalid repository info response: ${formatError(parsed.error)}`,
        );
      }
      return parsed.data;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * List contents of a directory in a repository
   */
  async listDirectory(
    owner: string,
    repo: string,
    path: string,
    ref?: string,
    options?: {
      /**
       * Called when the returned entries are known to be fewer than what the
       * directory holds, either because the API capped the page or because an
       * item did not parse. A caller that only consumes the entries it got back
       * can ignore this; one that treats them as the directory's complete
       * content must not, because what is missing here is indistinguishable
       * from what the directory never had.
       */
      onIncompleteListing?: () => void;
    },
  ): Promise<GitHubFileEntry[]> {
    try {
      const { data } = await this.octokit.repos.getContent({
        owner,
        repo,
        path,
        ref,
      });

      // API returns single object for files, array for directories
      if (!Array.isArray(data)) {
        throw new GitHubClientError(`Path ${quoteForLog(path)} is not a directory`);
      }

      const entries: GitHubFileEntry[] = [];
      for (const item of data) {
        const parsed = GitHubFileEntrySchema.safeParse(item);
        if (parsed.success) {
          entries.push(parsed.data);
        }
      }
      // The cap is reported against what the API returned, not against what
      // survived parsing: a single unparsable item in a capped page would
      // otherwise bring the count under the cap and hide the truncation.
      if (data.length >= GITHUB_CONTENTS_DIRECTORY_LIMIT || entries.length !== data.length) {
        options?.onIncompleteListing?.();
      }
      return entries;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * The paths a tree records as executable (git mode `100755`). The contents
   * API says nothing about a file's mode, so a script fetched through it
   * lands without its executable bit; one tree listing per fetch supplies
   * the bit for every file at once. `truncated` is the API's own flag: a
   * tree past its size limit is returned in part, and a path it left out
   * is indistinguishable from a plain file.
   */
  async listExecutablePaths(
    owner: string,
    repo: string,
    ref: string,
  ): Promise<{ paths: Set<string>; truncated: boolean }> {
    try {
      const { data } = await this.octokit.git.getTree({
        owner,
        repo,
        tree_sha: ref,
        recursive: "1",
      });
      const paths = new Set<string>();
      for (const entry of data.tree) {
        if (entry.type === "blob" && entry.mode === "100755" && typeof entry.path === "string") {
          paths.add(entry.path);
        }
      }
      return { paths, truncated: data.truncated === true };
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Get raw file content from a repository
   */
  async getFileContent(owner: string, repo: string, path: string, ref?: string): Promise<string> {
    try {
      const { data } = await this.octokit.repos.getContent({
        owner,
        repo,
        path,
        ref,
        mediaType: {
          format: "raw",
        },
      });

      // When using raw format, data is returned as a string
      if (typeof data === "string") {
        return data;
      }

      // Fallback: if data is an object with content (base64 encoded)
      if (!Array.isArray(data) && "content" in data && data.content) {
        return Buffer.from(data.content, "base64").toString("utf-8");
      }

      throw new GitHubClientError(`Unexpected response format for file content`);
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Check if a file exists and is within size limits
   */
  async getFileInfo(
    owner: string,
    repo: string,
    path: string,
    ref?: string,
  ): Promise<GitHubFileEntry | null> {
    try {
      const { data } = await this.octokit.repos.getContent({
        owner,
        repo,
        path,
        ref,
      });

      // Ensure it's a file, not a directory
      if (Array.isArray(data)) {
        return null; // It's a directory
      }

      const parsed = GitHubFileEntrySchema.safeParse(data);
      if (!parsed.success) {
        return null;
      }

      if (parsed.data.size > MAX_FILE_SIZE) {
        throw new GitHubClientError(
          // `path` names a file in the remote repository, so it is stripped
          // and quoted before it reaches a terminal.
          `File ${quoteForLog(path)} exceeds maximum size limit of ${MAX_FILE_SIZE_MB}MB`,
        );
      }

      return parsed.data;
    } catch (error: unknown) {
      if (error instanceof RequestError && error.status === 404) {
        return null;
      }
      if (error instanceof GitHubClientError && error.statusCode === 404) {
        return null;
      }
      throw this.handleError(error);
    }
  }

  /**
   * Validate that a repository exists and is accessible
   */
  async validateRepository(owner: string, repo: string): Promise<boolean> {
    try {
      await this.getRepoInfo(owner, repo);
      return true;
    } catch (error) {
      if (error instanceof GitHubClientError && error.statusCode === 404) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Resolve a ref (branch, tag, or SHA) to a full commit SHA.
   */
  async resolveRefToSha(owner: string, repo: string, ref: string): Promise<string> {
    try {
      const { data } = await this.octokit.repos.getCommit({
        owner,
        repo,
        ref,
      });
      return data.sha;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * The commit a branch or tag of the repository points to, looked up by its
   * exact name: `ref` is `heads/<branch>` or `tags/<tag>`, and nothing else
   * resolves (no shorthand, no commit SHA, no other repository of the fork
   * network). An annotated tag is peeled to its commit. `undefined` when the
   * repository has no such ref.
   */
  async getRefCommitSha(params: {
    owner: string;
    repo: string;
    ref: string;
  }): Promise<string | undefined> {
    const { owner, repo, ref } = params;
    try {
      let { type, sha } = (await this.octokit.git.getRef({ owner, repo, ref })).data.object;
      // A tag object may point to another tag object; Git does not bound the
      // chain, but rulesync does.
      for (let depth = 0; type === "tag" && depth < MAX_TAG_PEEL_DEPTH; depth++) {
        ({ type, sha } = (
          await this.octokit.git.getTag({ owner, repo, tag_sha: sha })
        ).data.object);
      }
      if (type !== "commit") {
        throw new GitHubClientError(`${ref} does not point to a commit (${type})`);
      }
      return sha;
    } catch (error) {
      const handled = this.handleError(error);
      if (handled.statusCode === 404) {
        return undefined;
      }
      throw handled;
    }
  }

  /**
   * How `head` relates to `base` in the repository's history: `"identical"`,
   * `"ahead"` (`base` is an ancestor of `head`), `"behind"` or `"diverged"`.
   * GitHub serves commits of the whole fork network through any repository
   * of it, so this is what tells a commit of `owner/repo` itself from one that
   * only exists in a fork.
   */
  async compareCommits(params: {
    owner: string;
    repo: string;
    base: string;
    head: string;
  }): Promise<string> {
    const { owner, repo, base, head } = params;
    try {
      const { data } = await this.octokit.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead: `${base}...${head}`,
        // Only the status is needed, not the commit list or the file diff.
        per_page: 1,
      });
      return data.status;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Get the latest release from a repository
   */
  async getLatestRelease(owner: string, repo: string): Promise<GitHubRelease> {
    try {
      const { data } = await this.octokit.repos.getLatestRelease({ owner, repo });
      return this.parseRelease(data);
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * List releases of a repository, newest first, one API page at a time.
   */
  async listReleases(params: {
    owner: string;
    repo: string;
    perPage?: number;
    page?: number;
  }): Promise<GitHubRelease[]> {
    const { owner, repo, perPage = 100, page = 1 } = params;
    try {
      const { data } = await this.octokit.repos.listReleases({
        owner,
        repo,
        per_page: perPage,
        page,
      });
      return data.map((item) => this.parseRelease(item));
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Get a single release by its tag name
   */
  async getReleaseByTag(params: {
    owner: string;
    repo: string;
    tag: string;
  }): Promise<GitHubRelease> {
    const { owner, repo, tag } = params;
    try {
      const { data } = await this.octokit.repos.getReleaseByTag({ owner, repo, tag });
      return this.parseRelease(data);
    } catch (error) {
      throw this.handleError(error);
    }
  }

  private parseRelease(data: unknown): GitHubRelease {
    const parsed = GitHubReleaseSchema.safeParse(data);
    if (!parsed.success) {
      throw new GitHubClientError(`Invalid release info response: ${formatError(parsed.error)}`);
    }
    return parsed.data;
  }

  /**
   * Handle errors from Octokit and convert to GitHubClientError
   */
  private handleError(error: unknown): GitHubClientError {
    if (error instanceof GitHubClientError) {
      return error;
    }

    if (error instanceof RequestError) {
      const responseData = error.response?.data;
      const message = this.extractErrorMessage(responseData, error.message);
      const apiError: GitHubApiError | undefined = message ? { message } : undefined;
      const errorMessage = this.getErrorMessage(error.status, apiError);
      return new GitHubClientError(errorMessage, error.status, apiError);
    }

    if (error instanceof Error) {
      return new GitHubClientError(error.message);
    }

    return new GitHubClientError("Unknown error occurred");
  }

  /**
   * Extract error message from response data
   */
  private extractErrorMessage(data: unknown, fallback: string): string {
    if (typeof data === "object" && data !== null && "message" in data) {
      const record = data as Record<string, unknown>;
      const msg = record["message"];
      if (typeof msg === "string") {
        return msg;
      }
    }
    return fallback;
  }

  /**
   * Get human-readable error message for HTTP status codes
   */
  private getErrorMessage(statusCode: number, apiError?: GitHubApiError): string {
    // The message comes from the API, which relays text the repository owner
    // wrote, so it reaches the terminal stripped of anything that could forge a
    // line around it.
    const baseMessage = stripControlCharacters(apiError?.message ?? `HTTP ${statusCode}`);

    switch (statusCode) {
      case 401:
        return `Authentication failed: ${baseMessage}. Check your GitHub token.`;
      case 403:
        if (baseMessage.toLowerCase().includes("rate limit")) {
          return `GitHub API rate limit exceeded. ${this.hasToken ? "Try again later." : "Consider using a GitHub token."}`;
        }
        return `Access forbidden: ${baseMessage}. Check repository permissions.`;
      case 404:
        return `Not found: ${baseMessage}`;
      case 422:
        return `Invalid request: ${baseMessage}`;
      default:
        return `GitHub API error: ${baseMessage}`;
    }
  }
}
