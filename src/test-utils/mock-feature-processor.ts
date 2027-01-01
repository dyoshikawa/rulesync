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
  listUnreadableSourceFilePaths: ReturnType<typeof vi.fn>;
  getRemovedPaths: ReturnType<typeof vi.fn>;
  hasFailedRemoval: ReturnType<typeof vi.fn>;
  getSweepWrites: ReturnType<typeof vi.fn>;
  warnForGenerate: ReturnType<typeof vi.fn>;
  mayRemoveOrphans: ReturnType<typeof vi.fn>;
} {
  return {
    emitsToolFilesForEmptySource: vi.fn().mockReturnValue(false),
    hasRulesyncSourceLoadFailure: vi.fn().mockReturnValue(false),
    listUnreadableSourceFilePaths: vi.fn().mockReturnValue([]),
    getRemovedPaths: vi.fn().mockReturnValue([]),
    // A sweep that could not delete a path; false unless a test sets it.
    hasFailedRemoval: vi.fn().mockReturnValue(false),
    getSweepWrites: vi.fn().mockReturnValue({ paths: [], keyOperations: [] }),
    // RulesProcessor's generate-only warnings; harmless on other processors.
    warnForGenerate: vi.fn().mockResolvedValue(undefined),
    // Follows the mock it is spread into, whose own override wins.
    mayRemoveOrphans: vi.fn(function (this: { hasRulesyncSourceLoadFailure(): boolean }) {
      return !this.hasRulesyncSourceLoadFailure();
    }),
  };
}
