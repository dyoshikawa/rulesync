import { vi } from "vite-plus/test";

// For the `mocking` project only, and its first setup file: each test file loads
// every module anew, so that its `vi.mock()` calls apply to all of them and none
// of the previous file's is left in one. Vitest itself drops the mocks after each
// file. Done here and not in a hook, as no hook runs in a file that fails to load
// or whose tests are all skipped.
vi.resetModules();
