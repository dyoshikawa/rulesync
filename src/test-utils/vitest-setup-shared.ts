import { afterAll, vi } from "vite-plus/test";

// Test files run one after another in the same worker process (see
// `vitest.config.ts`). This file runs again for each of them and undoes what a
// file can leave behind in the process, so that no file depends on the ones that
// happened to run before it. It imports nothing from `src/`: a module loaded here
// would be loaded before the `vi.mock()` calls of the test file apply.
type ProcessState = {
  envObject: NodeJS.ProcessEnv;
  env: NodeJS.ProcessEnv;
  cwd: string;
  fetch: typeof fetch;
  properties: (readonly [string, PropertyDescriptor | undefined])[];
};

// As it was before the first file of this process.
const holder = globalThis as { rulesyncTestProcessState?: ProcessState };
const original = (holder.rulesyncTestProcessState ??= {
  envObject: process.env,
  env: { ...process.env },
  cwd: process.cwd(),
  fetch: globalThis.fetch,
  properties: ["argv", "execPath", "platform"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(process, name)] as const,
  ),
});

function restore(): void {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // A file may have replaced the whole object; `vi.stubEnv()` writes to this one.
  process.env = original.envObject;
  for (const name of Object.keys(process.env)) {
    if (!(name in original.env)) delete process.env[name];
  }
  Object.assign(process.env, original.env);
  if (process.cwd() !== original.cwd) process.chdir(original.cwd);
  for (const [name, descriptor] of original.properties) {
    if (descriptor) Object.defineProperty(process, name, descriptor);
  }
  process.exitCode = undefined;
  globalThis.fetch = original.fetch;
}

// Before each file too: no hook runs in a file that fails to load.
restore();
afterAll(restore);
