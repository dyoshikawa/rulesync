import { afterAll, vi } from "vite-plus/test";

import { fallbackLogger } from "../utils/logger.js";

// The files of the `shared` project (see `vitest.config.ts`) run one after
// another in the same worker process. This file runs again for each of them and
// undoes what a file can leave behind, so that no file depends on the ones that
// happened to run before it.
const envObject = process.env;
const originalEnv = { ...envObject };
const originalCwd = process.cwd();
const originalFetch = globalThis.fetch;
const originalProcess = (["argv", "execPath", "platform"] as const).map(
  (name) => [name, Object.getOwnPropertyDescriptor(process, name)] as const,
);

afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // A file may have replaced the whole object; `vi.stubEnv()` writes to this one.
  process.env = envObject;
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnv)) delete process.env[name];
  }
  Object.assign(process.env, originalEnv);
  if (process.cwd() !== originalCwd) process.chdir(originalCwd);
  for (const [name, descriptor] of originalProcess) {
    if (descriptor) Object.defineProperty(process, name, descriptor);
  }
  process.exitCode = undefined;
  globalThis.fetch = originalFetch;
  // Resolving a configuration sets this process-wide logger, `silent` included.
  fallbackLogger.configure({ verbose: false, silent: false });
});
