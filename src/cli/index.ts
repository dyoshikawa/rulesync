#!/usr/bin/env node

import { run } from "./run.js";

// The entry of the standalone executables and of `bun run dev`. The npm package
// starts from `npm.ts` instead.
void run({ loadProgram: () => import("./program.js") });
