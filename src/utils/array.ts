/** The distinct values of `values`, in order of first occurrence. */
export function uniq<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/**
 * The entries of `values` that `allowed` also holds, in the order of `values`.
 * An entry `values` repeats is repeated in the result.
 */
export function intersection<T>(values: readonly T[], allowed: readonly T[]): T[] {
  const allowedValues = new Set(allowed);
  return values.filter((value) => allowedValues.has(value));
}
