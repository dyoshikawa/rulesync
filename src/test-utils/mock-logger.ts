import { type Mock, vi } from "vite-plus/test";

import type { Logger } from "../utils/logger.js";

export type MockLogger = {
  [K in keyof Logger]: Logger[K] extends (...args: infer A) => infer R
    ? Mock<(...args: A) => R>
    : Logger[K];
};

export function createMockLogger(): MockLogger {
  return {
    configure: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: false,
    silent: false,
    reportsWhileSilent: false,
    jsonMode: false,
    captureData: vi.fn(),
    getJsonData: vi.fn().mockReturnValue({}),
    outputJson: vi.fn(),
  } satisfies Logger;
}

/**
 * Everything an error says, down its `cause` chain and through the `errors`
 * of an `AggregateError`: each message and stack, and the text properties a
 * failed child process adds (`cmd`, `stdout`, `stderr`). A value that is not
 * an error is stringified.
 */
export function getErrorChainText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (!(current instanceof Error)) {
      parts.push(typeof current === "string" ? current : (JSON.stringify(current) ?? ""));
      continue;
    }
    parts.push(current.message, current.stack ?? "");
    for (const value of Object.values(current)) {
      if (typeof value === "string") {
        parts.push(value);
      }
    }
    queue.push(current.cause);
    if (current instanceof AggregateError) {
      queue.push(...current.errors);
    }
  }
  return parts.join("\n");
}

/**
 * Everything a mock logger was handed, as one text: each message with its
 * arguments (an error with its whole `cause` chain), and each value captured
 * for the `--json` document. For asserting that something (a credential, say)
 * appears in none of a run's output.
 */
export function getLoggedText(logger: MockLogger): string {
  const calls: unknown[][] = [
    ...logger.info.mock.calls,
    ...logger.success.mock.calls,
    ...logger.warn.mock.calls,
    ...logger.error.mock.calls,
    ...logger.debug.mock.calls,
  ];
  const captured = logger.captureData.mock.calls.map(
    ([key, value]) => `${key}=${JSON.stringify(value)}`,
  );
  const stringify = (value: unknown): string =>
    value instanceof Error ? getErrorChainText(value) : String(value);
  return [...calls.map((args) => args.map(stringify).join(" ")), ...captured].join("\n");
}
