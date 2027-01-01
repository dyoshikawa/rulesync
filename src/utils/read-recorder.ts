import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The files a tool's loader reads, in reading order, each with whether it holds
 * nothing but whitespace. The parsers report "Unexpected end of JSON input"
 * without naming the file, and a loader may read another file than the one its
 * settable path names, so the reads are the only common place to learn it from.
 *
 * In a module of its own, importing nothing of rulesync's, because `file.ts`
 * records the reads and the users of the record import `file.ts`.
 */
export type RecordedReads = ReadonlyMap<string, { isBlank: boolean }>;

type Recorder = { reads: Map<string, { isBlank: boolean }>; passedOver: Set<string> };

const recorders = new AsyncLocalStorage<Recorder>();

export async function withRecordedReads<T>(operation: () => Promise<T>): Promise<{
  result: T;
  reads: RecordedReads;
  /** See {@link recordPassedOver}. */
  passedOver: ReadonlySet<string>;
}> {
  const recorder: Recorder = { reads: new Map(), passedOver: new Set() };
  return { result: await recorders.run(recorder, operation), ...recorder };
}

export function getRecordedReads(): RecordedReads {
  return recorders.getStore()?.reads ?? new Map();
}

const CONFIG_FILE_PATTERN = /\.(?:jsonc?|json5|toml|ya?ml)$/;

/**
 * Whether nothing but blank config files was read, so that there is nothing to load.
 * With content in any of the files a failure counts, whichever file it names: the
 * loader may have read another one for a restriction, which must not get lost.
 */
export function holdsOnlyBlankConfigs(reads: RecordedReads): boolean {
  return (
    reads.size > 0 &&
    [...reads].every(([filePath, { isBlank }]) => isBlank && CONFIG_FILE_PATTERN.test(filePath))
  );
}

/** Record a file that is there, whether or not it could be read. */
export function recordRead({ filePath, isBlank }: { filePath: string; isBlank: boolean }): void {
  const reads = recorders.getStore()?.reads;
  if (!reads) return;
  // A file read again moves to the end.
  reads.delete(filePath);
  reads.set(filePath, { isBlank });
}

/**
 * Record a file the loader does not read because another file of the same tool
 * takes its place, so that an import that finds that one blank can name it. It
 * need not exist.
 */
export function recordPassedOver(filePath: string): void {
  recorders.getStore()?.passedOver.add(filePath);
}
