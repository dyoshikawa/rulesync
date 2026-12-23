import * as v from "../utils/valibot.js";
import { ALL_FEATURES_WITH_WILDCARD } from "./features.js";
import { FetchTargetSchema } from "./fetch-targets.js";
import type { GitProvider } from "./git-provider.js";

/**
 * Conflict resolution strategies for fetch command
 */
const ConflictStrategySchema = v.picklist(["skip", "overwrite"]);
export type ConflictStrategy = v.InferOutput<typeof ConflictStrategySchema>;

/**
 * GitHub file type from API response
 */
const GitHubFileTypeSchema = v.picklist(["file", "dir", "symlink", "submodule"]);

/**
 * GitHub file/directory entry from contents API
 */
export const GitHubFileEntrySchema = v.looseObject({
  name: v.string(),
  path: v.string(),
  sha: v.string(),
  size: v.number(),
  type: GitHubFileTypeSchema,
  download_url: v.nullable(v.string()),
});
export type GitHubFileEntry = v.InferOutput<typeof GitHubFileEntrySchema>;

/**
 * Parsed source specification for fetch command
 */
export type ParsedSource = {
  provider: GitProvider;
  owner: string;
  repo: string;
  ref?: string;
  path?: string;
};

/**
 * Fetch command options
 */
const FetchOptionsSchema = v.looseObject({
  target: v.optional(FetchTargetSchema),
  features: v.optional(v.array(v.picklist(ALL_FEATURES_WITH_WILDCARD))),
  ref: v.optional(v.string()),
  path: v.optional(v.string()),
  output: v.optional(v.string()),
  conflict: v.optional(ConflictStrategySchema),
  prune: v.optional(v.boolean()),
  skills: v.optional(v.array(v.string())),
  interactive: v.optional(v.boolean()),
  token: v.optional(v.string()),
  verbose: v.optional(v.boolean()),
  silent: v.optional(v.boolean()),
});
export type FetchOptions = v.InferOutput<typeof FetchOptionsSchema>;

/**
 * Result status for a single file fetch operation
 */
const FetchFileStatusSchema = v.picklist(["created", "overwritten", "skipped", "deleted"]);
type FetchFileStatus = v.InferOutput<typeof FetchFileStatusSchema>;

/**
 * Result of a single file fetch operation
 */
export type FetchFileResult = {
  relativePath: string;
  status: FetchFileStatus;
};

/**
 * Summary of fetch operation
 */
export type FetchSummary = {
  source: string;
  ref: string;
  files: FetchFileResult[];
  created: number;
  overwritten: number;
  skipped: number;
  deleted: number;
};

/**
 * GitHub API error response
 */
export type GitHubApiError = {
  message: string;
  documentation_url?: string;
};

/**
 * Configuration for GitHub client
 */
export type GitHubClientConfig = {
  token?: string;
  baseUrl?: string;
};

/**
 * Repository information from GitHub API
 */
export const GitHubRepoInfoSchema = v.looseObject({
  default_branch: v.string(),
  private: v.boolean(),
});
export type GitHubRepoInfo = v.InferOutput<typeof GitHubRepoInfoSchema>;

/**
 * GitHub release asset from releases API
 */
const GitHubReleaseAssetSchema = v.looseObject({
  name: v.string(),
  browser_download_url: v.string(),
  size: v.number(),
});
export type GitHubReleaseAsset = v.InferOutput<typeof GitHubReleaseAssetSchema>;

/**
 * GitHub release from releases API
 */
export const GitHubReleaseSchema = v.looseObject({
  tag_name: v.string(),
  name: v.nullable(v.string()),
  prerelease: v.boolean(),
  draft: v.boolean(),
  assets: v.array(GitHubReleaseAssetSchema),
  // Drafts have no publication date, and older API mirrors may omit the
  // remaining descriptive fields entirely, so all of them stay optional.
  published_at: v.optional(v.nullable(v.string())),
  created_at: v.optional(v.nullable(v.string())),
  body: v.optional(v.nullable(v.string())),
  html_url: v.optional(v.string()),
});
export type GitHubRelease = v.InferOutput<typeof GitHubReleaseSchema>;
