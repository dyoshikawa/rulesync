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

const recorders = new AsyncLocalStorage<Map<string, { isBlank: boolean }>>();

export async function withRecordedReads<T>(
  operation: () => Promise<T>,
): Promise<{ result: T; reads: RecordedReads }> {
  const reads = new Map<string, { isBlank: boolean }>();
  return { result: await recorders.run(reads, operation), reads };
}

export function getRecordedReads(): RecordedReads {
  return recorders.getStore() ?? new Map();
}

/** Record a file that is there, whether or not it could be read. */
export function recordRead({ filePath, isBlank }: { filePath: string; isBlank: boolean }): void {
  const reads = recorders.getStore();
  if (!reads) return;
  // A file read again moves to the end.
  reads.delete(filePath);
  reads.set(filePath, { isBlank });
}
