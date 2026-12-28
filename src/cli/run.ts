type Program = typeof import("./program.js");

/** Run the command line with the program that `loadProgram` gives. */
export async function run({
  loadProgram,
}: {
  loadProgram: () => Program | Promise<Program>;
}): Promise<void> {
  try {
    const { createProgram } = await loadProgram();
    createProgram().parse();
  } catch (error) {
    const { formatError } = await import("../utils/error.js");
    console.error(formatError(error));
    process.exit(1);
  }
}
