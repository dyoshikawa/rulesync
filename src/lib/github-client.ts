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
import { isRecord } from "../utils/type-guards.js";
import * as v from "../utils/valibot.js";
import {
  GITHUB_API_BASE_URL,
  type GitHubApiPathSegment,
  GitHubRequestError,
  requestGitHubApi,
} from "./github-api.js";

/**
 * GitHub's Contents API returns at most 1,000 entries for a directory and says
 * nothing about the ones it left out.
 * https://docs.github.com/en/rest/repos/contents#get-repository-content
 */
const GITHUB_CONTENTS_DIRECTORY_LIMIT = 1000;

/** How many annotated tags `getRefCommitSha` follows before giving up. */
const MAX_TAG_PEEL_DEPTH = 8;

/** The fields read from the endpoints whose response is not passed on. */
const GitHubCommitSchema = v.looseObject({ sha: v.string() });
const GitHubComparisonSchema = v.looseObject({ status: v.string() });
const GitHubGitObjectSchema = v.looseObject({
  object: v.looseObject({ type: v.string(), sha: v.string() }),
});
const GitHubTreeSchema = v.looseObject({
  tree: v.array(v.unknown()),
  truncated: v.optional(v.unknown()),
});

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
 * A file that did not arrive with the size its directory listing gives. That
 * need not be a failure: the listing has the length of a symlink's text, and
 * the download is the file it points to. See `getListedFileBuffer`.
 */
export class GitHubFileSizeError extends GitHubClientError {
  public readonly content: Buffer;

  constructor(params: { path: string; expected: number; content: Buffer }) {
    const { path, expected, content } = params;
    super(
      `Unexpected file size of ${quoteForLog(path)}: expected ${expected} bytes, received ${content.length}`,
    );
    this.name = "GitHubFileSizeError";
    this.content = content;
  }
}

/** A file over the size limit. */
export class GitHubFileTooLargeError extends GitHubClientError {
  public readonly size: number;

  constructor(params: { path: string; size: number }) {
    // `path` names a file in the remote repository, so it is stripped and
    // quoted before it reaches a terminal.
    super(`File ${quoteForLog(params.path)} exceeds maximum size limit of ${MAX_FILE_SIZE_MB}MB`);
    this.name = "GitHubFileTooLargeError";
    this.size = params.size;
  }
}

/** Check the shape of a response; `name` says in the error which one it was. */
function parseResponse<T extends v.GenericSchema>(params: {
  schema: T;
  data: unknown;
  name: string;
}): v.InferOutput<T> {
  const parsed = v.safeParse(params.schema, params.data);
  if (!parsed.success) {
    throw new GitHubClientError(`Invalid ${params.name} response: ${formatError(parsed.error)}`);
  }
  return parsed.data;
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
 * Client for the GitHub REST API
 */
export class GitHubClient {
  private readonly baseUrl: string;
  /** A `#` field, so that printing the client does not print the token. */
  readonly #token: string | undefined;

  constructor(config: GitHubClientConfig = {}) {
    // Validate custom baseUrl uses HTTPS to prevent token exposure
    if (config.baseUrl && !config.baseUrl.startsWith("https://")) {
      throw new GitHubClientError("GitHub API base URL must use HTTPS");
    }

    this.baseUrl = config.baseUrl || GITHUB_API_BASE_URL;
    this.#token = config.token;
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
      const data = await this.request({ owner, repo, endpoint: [] });
      return parseResponse({ schema: GitHubRepoInfoSchema, data, name: "repository info" });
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
      const data = await this.requestContent({ owner, repo, path, ref });

      // API returns single object for files, array for directories
      if (!Array.isArray(data)) {
        throw new GitHubClientError(`Path ${quoteForLog(path)} is not a directory`);
      }

      const entries: GitHubFileEntry[] = [];
      for (const item of data) {
        const parsed = v.safeParse(GitHubFileEntrySchema, item);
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
      const data = parseResponse({
        schema: GitHubTreeSchema,
        data: await this.request({
          owner,
          repo,
          endpoint: ["git", "trees", { name: "ref", value: ref }],
          query: { recursive: 1 },
        }),
        name: "tree",
      });
      const paths = new Set<string>();
      for (const entry of data.tree) {
        if (
          isRecord(entry) &&
          entry["type"] === "blob" &&
          entry["mode"] === "100755" &&
          typeof entry["path"] === "string"
        ) {
          paths.add(entry["path"]);
        }
      }
      return { paths, truncated: data.truncated === true };
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * A file as its bytes, refused with a {@link GitHubFileSizeError} when it does
   * not have the size its directory listing gives.
   */
  async getFileBuffer(params: {
    owner: string;
    repo: string;
    file: Pick<GitHubFileEntry, "path" | "size">;
    ref?: string;
  }): Promise<Buffer> {
    const { owner, repo, file, ref } = params;
    try {
      const data = await this.requestContent({
        owner,
        repo,
        path: file.path,
        ref,
        raw: { fileSize: file.size },
      });
      if (!Buffer.isBuffer(data)) {
        throw new GitHubClientError("Unexpected response format for file content");
      }
      if (data.length !== file.size) {
        throw new GitHubFileSizeError({ path: file.path, expected: file.size, content: data });
      }
      return data;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Get raw file content from a repository
   */
  async getFileContent(owner: string, repo: string, path: string, ref?: string): Promise<string> {
    try {
      const data = await this.requestContent({ owner, repo, path, ref, raw: true });

      // When using raw format, data is returned as a string
      if (typeof data === "string") {
        return data;
      }

      // Fallback: if data is an object with content (base64 encoded)
      if (isRecord(data) && typeof data["content"] === "string" && data["content"]) {
        return Buffer.from(data["content"], "base64").toString("utf-8");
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
      const data = await this.requestContent({ owner, repo, path, ref });

      // Ensure it's a file, not a directory
      if (Array.isArray(data)) {
        return null; // It's a directory
      }

      const parsed = v.safeParse(GitHubFileEntrySchema, data);
      if (!parsed.success) {
        return null;
      }

      if (parsed.data.size > MAX_FILE_SIZE) {
        throw new GitHubFileTooLargeError({ path, size: parsed.data.size });
      }

      return parsed.data;
    } catch (error: unknown) {
      const handled = this.handleError(error);
      if (handled.statusCode === 404) {
        return null;
      }
      throw handled;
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
      const data = await this.request({
        owner,
        repo,
        endpoint: ["commits", { name: "ref", value: ref }],
      });
      return parseResponse({ schema: GitHubCommitSchema, data, name: "commit" }).sha;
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
      const readObject = async (endpoint: GitHubApiPathSegment[]) =>
        parseResponse({
          schema: GitHubGitObjectSchema,
          data: await this.request({ owner, repo, endpoint }),
          name: "Git object",
        }).object;

      let { type, sha } = await readObject(["git", "ref", { name: "ref", value: ref }]);
      // A tag object may point to another tag object; Git does not bound the
      // chain, but rulesync does.
      for (let depth = 0; type === "tag" && depth < MAX_TAG_PEEL_DEPTH; depth++) {
        ({ type, sha } = await readObject(["git", "tags", { name: "tag object", value: sha }]));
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
      const data = await this.request({
        owner,
        repo,
        endpoint: ["compare", { name: "comparison", value: `${base}...${head}` }],
        // Only the status is needed, not the commit list or the file diff.
        query: { per_page: 1 },
      });
      return parseResponse({ schema: GitHubComparisonSchema, data, name: "comparison" }).status;
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Get the latest release from a repository
   */
  async getLatestRelease(owner: string, repo: string): Promise<GitHubRelease> {
    try {
      const data = await this.request({ owner, repo, endpoint: ["releases", "latest"] });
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
      const data = await this.request({
        owner,
        repo,
        endpoint: ["releases"],
        query: { per_page: perPage, page },
      });
      return parseResponse({
        schema: v.array(v.unknown()),
        data,
        name: "release list",
      }).map((item) => this.parseRelease(item));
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
      const data = await this.request({
        owner,
        repo,
        endpoint: ["releases", "tags", { name: "tag", value: tag }],
      });
      return this.parseRelease(data);
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /** `GET /repos/{owner}/{repo}`, or an endpoint below it. */
  private request(params: {
    owner: string;
    repo: string;
    endpoint: GitHubApiPathSegment[];
    query?: Record<string, string | number | undefined>;
    raw?: boolean | { fileSize: number };
  }): Promise<unknown> {
    const { owner, repo, endpoint, query, raw } = params;
    return requestGitHubApi({
      baseUrl: this.baseUrl,
      token: this.#token,
      segments: [
        "repos",
        { name: "owner", value: owner },
        { name: "repository", value: repo },
        ...endpoint,
      ],
      query,
      raw,
    });
  }

  /** The contents endpoint, whose path may name the repository's root. */
  private requestContent(params: {
    owner: string;
    repo: string;
    path: string;
    ref?: string;
    raw?: boolean | { fileSize: number };
  }): Promise<unknown> {
    const { owner, repo, path, ref, raw } = params;
    const isRoot = path === "" || path === ".";
    return this.request({
      owner,
      repo,
      endpoint: isRoot ? ["contents"] : ["contents", { name: "path", value: path }],
      query: { ref },
      raw,
    });
  }

  private parseRelease(data: unknown): GitHubRelease {
    return parseResponse({ schema: GitHubReleaseSchema, data, name: "release info" });
  }

  /**
   * Convert any error to a GitHubClientError
   */
  private handleError(error: unknown): GitHubClientError {
    if (error instanceof GitHubClientError) {
      return error;
    }

    if (error instanceof GitHubRequestError) {
      const apiError: GitHubApiError | undefined = error.message
        ? { message: error.message }
        : undefined;
      const errorMessage = this.getErrorMessage(error.status, apiError);
      return new GitHubClientError(errorMessage, error.status, apiError);
    }

    if (error instanceof Error) {
      return new GitHubClientError(error.message);
    }

    return new GitHubClientError("Unknown error occurred");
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
          return `GitHub API rate limit exceeded. ${this.#token ? "Try again later." : "Consider using a GitHub token."}`;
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
