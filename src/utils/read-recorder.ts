import { AsyncLocalStorage } from "node:async_hooks";

/** A file that was read: its content, unless reading it failed, and whether that is only whitespace. */
type RecordedRead = { isBlank: boolean; content?: string };

/**
 * The files a tool's loader reads, in reading order. The parsers report
 * "Unexpected end of JSON input" without naming the file, and a loader may read
 * another file than the one its settable path names, so the reads are the only
 * common place to learn it from.
 *
 * In a module of its own, importing nothing of rulesync's, because `file.ts`
 * records the reads and the users of the record import `file.ts`.
 */
export type RecordedReads = ReadonlyMap<string, RecordedRead>;

type Recorder = { reads: Map<string, RecordedRead>; passedOver: Set<string> };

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

/** Whether a load is being recorded and has read no files. */
export function recordedNoFileReads(): boolean {
  return recorders.getStore()?.reads.size === 0;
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
export function recordRead({ filePath, ...read }: { filePath: string } & RecordedRead): void {
  const reads = recorders.getStore()?.reads;
  if (!reads) return;
  // A file read again moves to the end.
  reads.delete(filePath);
  reads.set(filePath, read);
}

/**
 * Record a file the loader does not read because another file of the same tool
 * takes its place, so that an import that finds that one blank can name it. It
 * need not exist.
 */
export function recordPassedOver(filePath: string): void {
  recorders.getStore()?.passedOver.add(filePath);
}
