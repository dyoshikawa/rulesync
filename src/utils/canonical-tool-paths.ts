let canonicalPathsDepth = 0;

/**
 * Whether the tool home relocations that change an adapter's relative paths
 * (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) are switched off at the moment, see
 * {@link withCanonicalToolPaths}.
 */
export function areCanonicalToolPathsRequested(): boolean {
  return canonicalPathsDepth > 0;
}

/**
 * Run `fn` with the `CLAUDE_CONFIG_DIR` and `CODEX_HOME` relocations switched
 * off, so the Claude Code and Codex CLI adapters report their canonical
 * `.claude/...` and `.codex/...` paths. Used where paths are derived once for
 * the whole process (the shared-file write order derived at module load), which
 * must not depend on the ambient environment.
 *
 * Synchronous callbacks only. The switch is a process-wide counter that is
 * restored as soon as `fn` returns, so an async `fn` would see the canonical
 * paths only up to its first `await`: everything it does after that would
 * silently use the relocated paths again. A `fn` that returns a promise (or
 * any thenable) therefore throws, once the switch is restored.
 */
export function withCanonicalToolPaths<T>(fn: () => T): T {
  canonicalPathsDepth += 1;
  let result: T;
  try {
    result = fn();
  } finally {
    canonicalPathsDepth -= 1;
  }
  if (isThenable(result)) {
    throw new Error(
      "withCanonicalToolPaths takes a synchronous callback only; the callback returned a promise",
    );
  }
  return result;
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}
