import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What one run has already reported.
 *
 * `messages` holds the once-per-run warnings already emitted; `carriedFilesIncomplete`
 * records that a directory's supporting files could not all be read. The two
 * belong together because the second is only ever set beside one of the first:
 * every drop the loader makes is a warning it also prints.
 */
type RunWarningState = {
  messages: Set<string>;
  carriedFilesIncomplete: boolean;
  /**
   * Once-per-scope warnings that {@link resetRunWarningState} keeps: one CLI
   * command (or one MCP request) resolves its configuration before `generate`
   * resets the run's warnings, so a warning about the configuration and the
   * sources alike (a deprecated target alias) would otherwise print twice.
   */
  scopeMessages: Set<string>;
  /**
   * Entries one feature placed in a file shared with a later feature of the
   * same run, keyed by file: the later feature keeps them instead of treating
   * them as stale. Lives here because it needs exactly the run's lifetime.
   */
  sharedEntries: Map<string, readonly string[]>;
};

function createRunWarningState(): RunWarningState {
  return {
    messages: new Set(),
    carriedFilesIncomplete: false,
    scopeMessages: new Set(),
    sharedEntries: new Map(),
  };
}

/**
 * The state of a run that opened no scope of its own.
 * This lives in its own module, importing nothing of rulesync's, so the vitest
 * setup file can clear it between tests without pulling `logger.js` into every
 * test's module graph (which would defeat the module mocks some of those tests
 * install).
 */
const processWideState = createRunWarningState();

/**
 * The state an operation that opened its own scope uses instead.
 *
 * The MCP server does not serialize requests, so two runs can be in flight at
 * once. Sharing one set between them would let the first run spend the token
 * for a message and leave the second one's result silent about a diagnostic
 * that applies to it just as much. A scope gives each run its own bookkeeping.
 */
const scopedState = new AsyncLocalStorage<RunWarningState>();

function currentState(): RunWarningState {
  return scopedState.getStore() ?? processWideState;
}

/** Whether `message` has not been emitted yet; records it when it has not. */
export function claimWarnOnce(message: string): boolean {
  const { messages } = currentState();
  if (messages.has(message)) {
    return false;
  }
  messages.add(message);
  return true;
}

/**
 * Whether `message` has not been emitted yet in this scope; records it when it
 * has not. Unlike {@link claimWarnOnce}, a run's reset does not forget it.
 */
export function claimWarnOncePerScope(message: string): boolean {
  const { scopeMessages } = currentState();
  if (scopeMessages.has(message)) {
    return false;
  }
  scopeMessages.add(message);
  return true;
}

/**
 * Record that this run could not read everything a directory carries -- a file
 * it could not open, a walk that hit one of its bounds, a subtree it was denied.
 *
 * Kept here, beside the once-per-run messages, because it shares their lifetime
 * exactly: it is set at the moment such a shortfall is warned about, and cleared
 * when the next run resets its warnings.
 *
 * Deliberate refusals are not shortfalls. A hidden entry, a credential-shaped
 * name, a link into a pseudo-filesystem: those are files Rulesync never carries,
 * on every run, and a run that leaves them out has read its source in full.
 */
export function recordIncompleteCarriedFiles(): void {
  currentState().carriedFilesIncomplete = true;
}

/**
 * Whether {@link recordIncompleteCarriedFiles} fired in this run.
 *
 * A caller that deletes what a run did not write has to ask: a run holding an
 * incomplete picture of its source cannot tell a stale file from one whose
 * source it merely failed to read.
 */
export function hasIncompleteCarriedFiles(): boolean {
  return currentState().carriedFilesIncomplete;
}

/** Forget what was already reported, so the next run starts silent. */
export function resetRunWarningState(): void {
  const state = currentState();
  state.messages.clear();
  state.carriedFilesIncomplete = false;
  state.sharedEntries.clear();
}

/**
 * Record the entries a feature owns in a shared file for the rest of this run
 * (see `RunWarningState.sharedEntries`). A later call for the same key
 * replaces the earlier one.
 */
export function recordRunSharedEntries(key: string, entries: readonly string[]): void {
  currentState().sharedEntries.set(key, [...entries]);
}

/** The entries recorded for `key` in this run, or `undefined` when none were. */
export function getRunSharedEntries(key: string): readonly string[] | undefined {
  return currentState().sharedEntries.get(key);
}

const runFeaturesKey = (target: string): string => `run-features:${target}`;

/**
 * Record the features a generate or import runs for `target`, so an adapter
 * whose file another feature of the same run also writes can tell whether that
 * feature takes part.
 */
export function recordRunFeatures(target: string, features: readonly string[]): void {
  recordRunSharedEntries(runFeaturesKey(target), features);
}

/** The features recorded for `target` in this run, or `undefined` outside one. */
export function getRunFeatures(target: string): readonly string[] | undefined {
  return getRunSharedEntries(runFeaturesKey(target));
}

/**
 * Also forget the once-per-scope warnings. Only the test setup calls this:
 * there the process-wide scope outlives every test.
 */
export function resetScopeWarningState(): void {
  currentState().scopeMessages.clear();
}

/**
 * Run `operation` with its own once-per-run bookkeeping, so a concurrent run
 * neither spends its tokens nor clears its record.
 */
export async function withWarnOnceScope<T>(operation: () => Promise<T>): Promise<T> {
  return await scopedState.run(createRunWarningState(), operation);
}
