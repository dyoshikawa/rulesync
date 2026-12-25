import { createHash } from "node:crypto";

/**
 * Shape of content_hash values that rulesync writes (the output of
 * `computeInstallContentHash`), shared by the apm and gh install modes. Used
 * by `--frozen` integrity checks to decide whether a prior hash is comparable:
 * any value not matching this regex (e.g. written by the upstream `apm` CLI)
 * is skipped rather than throwing so that cross-tool interop works.
 */
export const RULESYNC_CONTENT_HASH_REGEX = /^sha256:[0-9a-f]{64}$/;

/**
 * SHA-256 over a canonical, order-independent representation of the deployed
 * files, shared by the apm and gh install modes. Written into the lockfile's
 * content hash so that `--frozen` installs can refuse to trust tampered output.
 */
export function computeInstallContentHash(
  files: ReadonlyArray<{ path: string; content: string | Buffer }>,
): string {
  const hash = createHash("sha256");
  for (const { path, content } of files) {
    hash.update(path);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Refuse, under `--frozen`, deployed files whose hash is not the one the
 * lockfile records. A lock written by an older rulesync, which read every file
 * as text and dropped a byte order mark, is told apart from changed content; it
 * is refused all the same, since different bytes decode to the same characters.
 */
export function assertLockedContentHashMatches(params: {
  files: ReadonlyArray<{ path: string; content: string | Buffer }>;
  contentHash: string;
  lockedContentHash: string;
  /** What the hash is of, as the error names it. */
  subject: string;
  installCommand: string;
}): void {
  const { files, contentHash, lockedContentHash, subject, installCommand } = params;
  if (contentHash === lockedContentHash) {
    return;
  }
  const legacyContentHash = computeInstallContentHash(
    files.map(({ path, content }) => ({
      path,
      content: typeof content === "string" ? content : new TextDecoder().decode(content),
    })),
  );
  if (legacyContentHash === lockedContentHash) {
    throw new Error(
      `The lockfile entry for ${subject} was written by an older Rulesync, which read every file as text. Run '${installCommand}' to refresh it at the locked commit, or '${installCommand} --update' to move to the latest one. Refusing to install it under --frozen.`,
    );
  }
  throw new Error(
    `content_hash mismatch for ${subject}: lock=${lockedContentHash} computed=${contentHash}. Refuse to trust the deployment under --frozen.`,
  );
}
