import { afterAll } from "vite-plus/test";

import { fallbackLogger } from "../utils/logger.js";

// For the `shared` project only: a file that mocks modules must be the first to
// load the logger, and gets a new one anyway.
afterAll(() => {
  // Resolving a configuration sets this process-wide logger, `silent` included.
  fallbackLogger.configure({ verbose: false, silent: false });
});
