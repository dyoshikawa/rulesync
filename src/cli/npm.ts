#!/usr/bin/env node

import { loadProgramWithCodeCache } from "./code-cache.js";
import { run } from "./run.js";

// The entry of the npm package, built to `dist/cli/index.js`. It is apart from
// `index.ts` because the code cache is of no use to the standalone executables,
// and `bun compile` makes them over 2 MB larger when they contain it.
void run({
  loadProgram: () =>
    loadProgramWithCodeCache({ entryPath: import.meta.filename }) ?? import("./program.js"),
});
