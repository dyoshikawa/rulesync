import { afterAll, vi } from "vite-plus/test";

// Test files run one after another in the same worker process (see
// `vitest.config.ts`). This file runs again for each of them and undoes what a
// file can leave behind in the process, so that no file depends on the ones that
// happened to run before it. It imports nothing from `src/`: a module loaded here
// would be loaded before the `vi.mock()` calls of the test file apply.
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
});
