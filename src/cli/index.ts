#!/usr/bin/env node

import { loadProgramWithCodeCache } from "./code-cache.js";

async function main(): Promise<void> {
  const { createProgram } =
    loadProgramWithCodeCache({ entryPath: import.meta.filename }) ?? (await import("./program.js"));
  createProgram().parse();
}

main().catch(async (error) => {
  const { formatError } = await import("../utils/error.js");
  console.error(formatError(error));
  process.exit(1);
});
