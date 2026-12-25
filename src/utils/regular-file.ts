import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

/**
 * Read a file as text, refusing anything that is not a regular file.
 *
 * The file is opened once and checked through that descriptor, so it cannot be
 * exchanged between the check and the read, and `O_NONBLOCK` (where the
 * platform has it) keeps a FIFO put in its place from blocking the open.
 */
export function readRegularFileSync(filePath: string): string {
  const descriptor = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new Error(`not a regular file: ${filePath}`);
    }
    return readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
}
