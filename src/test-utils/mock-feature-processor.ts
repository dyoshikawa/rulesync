import { join } from "node:path";

import { vi } from "vite-plus/test";

/**
 * The bookkeeping every `FeatureProcessor`/`DirFeatureProcessor` mock needs but
 * no individual test cares about. Spread it into a mock instead of restating
 * the members, so a new hook on the base class is one edit here rather than one
 * per mock literal.
 */
export function mockProcessorBase(): {
  emitsToolFilesForEmptySource: ReturnType<typeof vi.fn>;
  hasRulesyncSourceLoadFailure: ReturnType<typeof vi.fn>;
  getRemovedPaths: ReturnType<typeof vi.fn>;
  hasFailedRemoval: ReturnType<typeof vi.fn>;
  getSweepWrites: ReturnType<typeof vi.fn>;
  warnForGenerate: ReturnType<typeof vi.fn>;
} {
  return {
    emitsToolFilesForEmptySource: vi.fn().mockReturnValue(false),
    hasRulesyncSourceLoadFailure: vi.fn().mockReturnValue(false),
    getRemovedPaths: vi.fn().mockReturnValue([]),
    // A sweep that could not delete a path; false unless a test sets it.
    hasFailedRemoval: vi.fn().mockReturnValue(false),
    getSweepWrites: vi.fn().mockReturnValue({ paths: [], keyOperations: [] }),
    // RulesProcessor's generate-only warnings; harmless on other processors.
    warnForGenerate: vi.fn().mockResolvedValue(undefined),
  };
}

/**
 * A stand-in for a tool file a mocked processor's `loadToolFiles` returns. It
 * sits inside its output root (the working directory), so the link check
 * `import` and `convert` run on loaded tool files keeps it (see
 * `dropToolFilesResolvingOutsideRoot`).
 */
export function createStubToolFile(file: string): {
  file: string;
  getFilePath(): string;
  getOutputRoot(): string;
} {
  return {
    file,
    getFilePath: () => join(process.cwd(), file),
    getOutputRoot: () => process.cwd(),
  };
}
