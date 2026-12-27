import { afterAll, vi } from "vite-plus/test";

// For the `mocking` project only: each file loads every module anew, so that its
// `vi.mock()` calls apply to all of them and none reaches the next file. Vitest
// itself drops the mocks after each file.
afterAll(() => {
  vi.resetModules();
});
