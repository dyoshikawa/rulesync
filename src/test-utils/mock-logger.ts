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
 * Everything a mock logger was handed, as one text: each message with its
 * arguments, and each value captured for the `--json` document. For asserting
 * that something (a credential, say) appears in none of a run's output.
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
  return [...calls.map((args) => args.map(String).join(" ")), ...captured].join("\n");
}
