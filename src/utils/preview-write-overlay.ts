import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, resolve } from "node:path";

/**
 * What the file writes of one `--dry-run`/`--check` run would have left on
 * disk: the content a write would have written, or `null` for a file it would
 * have removed, keyed by the resolved path.
 *
 * A real run reads back what an earlier step wrote — two features merging
 * into one shared config file (Hermes' `plugins.enabled`, `.claude/settings.json`)
 * each see the other's write. A preview writes nothing, so without this a
 * later step would read the untouched file and decide differently from the run
 * it previews: report a write the real run skips as unchanged, or remove a file
 * the real run keeps because an earlier step had just added to it.
 *
 * Only text reads (`readFileContent`, `readFileContentOrNull`) and `fileExists`
 * consult it. Directory listings, globs, strict stats, buffer reads and link
 * checks still see the disk: a file a preview would create is not listed, and
 * one it would remove is still listed.
 *
 * This lives in its own module, importing nothing of rulesync's, so tests that
 * mock `file.js` wholesale still run their operation inside the scope.
 */
const previewWrites = new AsyncLocalStorage<{
  writes: Map<string, string | null>;
  /** Everything the run would change: for `--diff`, and for sweeps of one file. */
  changes: Map<string, string | Buffer | null>;
}>();

/**
 * Run `operation` with preview writes remembered for the rest of the scope.
 * Outside a scope nothing is remembered and every read goes to disk.
 */
export async function withPreviewWriteOverlay<T>(operation: () => Promise<T>): Promise<T> {
  return await previewWrites.run({ writes: new Map(), changes: new Map() }, operation);
}

/**
 * What an earlier preview write in this scope left at `filePath`: its content,
 * `null` for a removal, or `undefined` when no preview write touched it (read
 * the disk then).
 */
export function getPreviewWrite(filePath: string): string | null | undefined {
  return previewWrites.getStore()?.writes.get(resolve(filePath));
}

/** Remember that a preview would have written `content` to `filePath` (`null`: removed it). */
export function recordPreviewWrite({
  filePath,
  content,
}: {
  filePath: string;
  content: string | null;
}): void {
  previewWrites.getStore()?.writes.set(resolve(filePath), content);
  recordPreviewChange({ filePath, content });
}

/**
 * Remember that a preview would have left `content` at `filePath` (`null`:
 * removed it, or the whole directory there). Unlike {@link recordPreviewWrite},
 * later reads of the run still see the disk.
 */
export function recordPreviewChange({
  filePath,
  content,
}: {
  filePath: string;
  content: string | Buffer | null;
}): void {
  previewWrites.getStore()?.changes.set(resolve(filePath), content);
}

/**
 * Whether an earlier step of this preview would have removed `filePath`, itself
 * or with a directory above it. A sweep asks this so that a path several
 * targets sweep is reported once, as in a real run, where it is gone by then.
 */
export function isRemovedInPreview(filePath: string): boolean {
  const changes = previewWrites.getStore()?.changes;
  if (changes === undefined) return false;
  let current = resolve(filePath);
  for (;;) {
    const change = changes.get(current);
    // The nearest record decides: a file written after its directory was
    // removed is there.
    if (change !== undefined) return change === null;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** The last content recorded for each path in this scope, by resolved path. */
export function getPreviewChanges(): ReadonlyMap<string, string | Buffer | null> {
  return previewWrites.getStore()?.changes ?? new Map();
}
