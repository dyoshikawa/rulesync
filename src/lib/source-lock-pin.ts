import { quoteForLog } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import type { GitHubClient } from "./github-client.js";

const FULL_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/** Why the repository does not confirm a commit read from a lockfile. */
export type LockedCommitProblem = { detail: string; cause?: unknown };

/** Statuses that say GitHub knows no such commit or ref in the repository's network. */
const UNKNOWN_COMMIT_STATUSES: ReadonlySet<unknown> = new Set([404, 422]);

function meansUnknownCommit(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    UNKNOWN_COMMIT_STATUSES.has(error.statusCode)
  );
}

type LockedCommitQuestion = {
  client: GitHubClient;
  owner: string;
  repo: string;
  commit: string;
  ref: string;
  /** Names the pin in an error (`rulesync.lock pins <source> to`). */
  pin: string;
};

/**
 * Why `commit`, read from a lockfile, is not one that `ref`, the ref a source is
 * installed at, stands for, or `undefined` when it is: the very commit when
 * `ref` is a full commit SHA, and otherwise what `ref` points to or one of its
 * ancestors (see {@link findCommitHistoryProblem}). Shared by every install mode
 * that downloads through the GitHub API.
 */
export async function findLockedCommitProblem(
  question: LockedCommitQuestion,
): Promise<LockedCommitProblem | undefined> {
  const { commit, ref } = question;
  if (FULL_COMMIT_SHA_PATTERN.test(ref) && ref.toLowerCase() !== commit.toLowerCase()) {
    return { detail: `the source declares the commit ${ref}` };
  }
  // Asked for the very commit too. The answer also shows that the repository
  // and the commit can be read: a directory listing that finds neither reads as
  // an empty source, whose deployed files would then be removed as stale.
  return await findCommitHistoryProblem(question);
}

/**
 * Why `commit`, read from a lockfile, is not `ref` or one of its ancestors in
 * the repository, or `undefined` when it is.
 *
 * `ref` has to come from the manifest or the repository, never from the lock
 * alone, which is as easy to edit as the commit it pins. GitHub serves the
 * commits of pull requests and of the whole fork network through a repository,
 * so a lockfile edited to pin one of them would otherwise install its files
 * under the source's name.
 *
 * Throws when GitHub did not answer the question (a rate limit, the network):
 * that says nothing about the lock, so the error does not point to `--update`.
 */
export async function findCommitHistoryProblem({
  client,
  owner,
  repo,
  commit,
  ref,
  pin,
}: LockedCommitQuestion): Promise<LockedCommitProblem | undefined> {
  let status: string;
  try {
    // The ref is the base and the locked commit the head: GitHub lists the
    // commits the head has that the base lacks, none for an ancestor, where
    // the other way round would list every commit made since the pin.
    status = await client.compareCommits({ owner, repo, base: ref, head: commit });
  } catch (error) {
    if (meansUnknownCommit(error)) {
      return {
        detail: `GitHub could not compare it with ${quoteForLog(ref)}, which may have been deleted (${formatError(error)})`,
        cause: error,
      };
    }
    throw new Error(
      `Failed to check the commit ${pin} (${commit}) against ${quoteForLog(ref)}: ${formatError(error)}`,
      { cause: error },
    );
  }
  return status === "identical" || status === "behind"
    ? undefined
    : { detail: `that commit is not in the history of ${quoteForLog(ref)} (${status})` };
}
