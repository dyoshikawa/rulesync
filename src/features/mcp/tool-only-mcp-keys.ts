/**
 * MCP server fields only one tool reads and that have no canonical
 * counterpart. Such a field is authored in `.rulesync/mcp.jsonc` under a
 * tool-prefixed `canonical` key (`crushSessionless`, `copilotcliOidc`), and the
 * tool's generator writes it under the tool's own `native` name
 * (`sessionless`, `oidc`). `RulesyncMcp.getMcpServers()` strips both spellings,
 * so no other tool's config receives them; the owning generator reads them back
 * off the unfiltered source (`RulesyncMcp.getRawMcpServer()`) with
 * {@link readToolOnlyMcpKeys}.
 */
export type ToolOnlyMcpKey = {
  /** The tool-prefixed key the field is authored under. */
  canonical: string;
  /** The key the tool itself reads. */
  native: string;
  /** Whether a value is one the tool can read. */
  accepts: (value: unknown) => boolean;
  /**
   * Whether a source entry spelled the tool's own way is honoured as a
   * fallback for the canonical key. Defaults to true; turn it off for a native
   * name `RulesyncMcp.getMcpServers()` cannot strip for other tools.
   */
  rawFallback?: boolean;
};

/** One tool-only key found on a server, under the key it was written with. */
export type AuthoredToolOnlyMcpKey<K extends ToolOnlyMcpKey> = {
  entry: K;
  /** The spelling the value was written with: `entry.canonical` or `entry.native`. */
  key: string;
  value: unknown;
};

/**
 * Find the tool-only keys of one raw source server entry.
 *
 * `invalidCanonical` says what happens when the canonical key holds a value
 * the tool cannot read: `"fallBackToNative"` tries the native spelling next
 * and reports the key only when neither is accepted, while `"reject"` lets the
 * canonical key win over the native one whenever it is set, so a malformed
 * canonical value is reported even when a valid native one sits beside it.
 *
 * `rejected` lists each key that was set but not accepted, under the first
 * spelling that is set (the canonical one first).
 */
export function readToolOnlyMcpKeys<K extends ToolOnlyMcpKey>({
  keys,
  rawServer,
  invalidCanonical,
}: {
  keys: readonly K[];
  rawServer: Record<string, unknown>;
  invalidCanonical: "fallBackToNative" | "reject";
}): {
  found: AuthoredToolOnlyMcpKey<K>[];
  rejected: { entry: K; key: string }[];
} {
  const found: AuthoredToolOnlyMcpKey<K>[] = [];
  const rejected: { entry: K; key: string }[] = [];
  for (const entry of keys) {
    const { canonical, native, accepts } = entry;
    const rawFallback = entry.rawFallback ?? true;
    const candidates =
      invalidCanonical === "reject"
        ? [rawServer[canonical] !== undefined || !rawFallback ? canonical : native]
        : rawFallback
          ? [canonical, native]
          : [canonical];
    const key = candidates.find(
      (candidate) => rawServer[candidate] !== undefined && accepts(rawServer[candidate]),
    );
    if (key !== undefined) {
      found.push({ entry, key, value: rawServer[key] });
      continue;
    }
    const rejectedKey = [canonical, native].find((spelling) => rawServer[spelling] !== undefined);
    if (rejectedKey !== undefined) rejected.push({ entry, key: rejectedKey });
  }
  return { found, rejected };
}

/**
 * Write the accepted canonical tool-only keys of `from` onto `to` under the
 * tool's own names. A value the tool cannot read is left out.
 */
export function writeToolOnlyMcpKeys({
  keys,
  from,
  to,
}: {
  keys: readonly ToolOnlyMcpKey[];
  from: Record<string, unknown>;
  to: Record<string, unknown>;
}): void {
  for (const { canonical, native, accepts } of keys) {
    if (accepts(from[canonical])) {
      to[native] = from[canonical];
    }
  }
}

/**
 * Split the tool-only keys off a server: `taken` holds each one that is set
 * (the canonical spelling wins over the native one) with the key it was
 * written with, and `rest` is the server without either spelling of any key.
 */
export function takeToolOnlyMcpKeys<K extends ToolOnlyMcpKey, T extends Record<string, unknown>>({
  keys,
  server,
}: {
  keys: readonly K[];
  server: T;
}): {
  taken: AuthoredToolOnlyMcpKey<K>[];
  rest: T;
} {
  const taken: AuthoredToolOnlyMcpKey<K>[] = [];
  const rest: T = { ...server };
  for (const entry of keys) {
    const { canonical, native } = entry;
    const key =
      rest[canonical] !== undefined ? canonical : rest[native] !== undefined ? native : undefined;
    if (key !== undefined) {
      taken.push({ entry, key, value: rest[key] });
    }
    delete rest[canonical];
    delete rest[native];
  }
  return { taken, rest };
}

/**
 * For import: move each tool-only key a tool config holds under the tool's own
 * name to its canonical key. A value the tool cannot read keeps the native
 * spelling.
 */
export function namespaceToolOnlyMcpKeys({
  keys,
  server,
}: {
  keys: readonly ToolOnlyMcpKey[];
  server: Record<string, unknown>;
}): Record<string, unknown> {
  const result: Record<string, unknown> = { ...server };
  for (const { canonical, native, accepts } of keys) {
    if (!accepts(result[native])) continue;
    result[canonical] = result[native];
    delete result[native];
  }
  return result;
}
