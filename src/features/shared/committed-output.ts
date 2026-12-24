/**
 * Whether the `--delete` orphan sweep must leave a target's directory alone.
 * A `committedOutput` target's files are part of the repository, beside ones
 * people write there by hand (a Warp Factories definition, say), and nothing
 * on disk tells those apart from the generated ones. Project scope only: a
 * home directory holds no committed output.
 */
export function skipsCommittedOutputSweep({
  meta,
  global,
  forDeletion,
}: {
  meta: { committedOutput?: boolean };
  global: boolean;
  /** False when the directory is read for an import, which nothing keeps out. */
  forDeletion: boolean;
}): boolean {
  return forDeletion && meta.committedOutput === true && !global;
}
