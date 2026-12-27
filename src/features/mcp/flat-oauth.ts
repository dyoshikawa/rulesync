import { quoteForLog } from "../../utils/control-characters.js";
import { isPlainObject, isStringArray } from "../../utils/type-guards.js";

/**
 * Translation between the canonical (Claude Code style) `oauth` object of a
 * remote MCP server and the flat `oauthClientId` / `oauthScopes` fields some
 * tools (Copilot CLI, Devin) read on the server entry itself.
 */

export type OauthFieldMapping = {
  /** Fields to set on the server entry. */
  patch?: Record<string, unknown>;
  /** Why the nested value does not go out. */
  warning?: string;
};

/** Maps one canonical `oauth` value onto a flat field of the server entry. */
export type OauthFieldMapper = (params: {
  oauth: Record<string, unknown>;
  server: Record<string, unknown>;
}) => OauthFieldMapping;

export const keptNativeWarning = (nativeKey: string, canonicalKey: string): string =>
  `keeping ${quoteForLog(nativeKey)} and dropping ${quoteForLog(`oauth.${canonicalKey}`)}, which sets the same field.`;

export const malformedWarning = (key: string, expected: string): string =>
  `dropping malformed ${quoteForLog(`oauth.${key}`)}: expected ${expected}.`;

function isNonEmptyStringArray(value: unknown): value is string[] {
  return isStringArray(value) && value.length > 0;
}

export function mapOauthClientId({
  oauth,
  server,
}: {
  oauth: Record<string, unknown>;
  server: Record<string, unknown>;
}): OauthFieldMapping {
  const clientId = oauth["clientId"];
  if (clientId === undefined) return {};
  if (Object.hasOwn(server, "oauthClientId")) {
    return { warning: keptNativeWarning("oauthClientId", "clientId") };
  }
  if (typeof clientId === "string" && clientId.trim() !== "") {
    return { patch: { oauthClientId: clientId } };
  }
  return { warning: malformedWarning("clientId", "a non-empty string") };
}

export function mapOauthScopes({
  oauth,
  server,
}: {
  oauth: Record<string, unknown>;
  server: Record<string, unknown>;
}): OauthFieldMapping {
  const scopes = oauth["scopes"];
  const scope = oauth["scope"];
  if (scopes === undefined && scope === undefined) return {};
  if (Object.hasOwn(server, "oauthScopes")) {
    return { warning: keptNativeWarning("oauthScopes", scopes !== undefined ? "scopes" : "scope") };
  }
  if (scopes !== undefined) {
    if (!isNonEmptyStringArray(scopes)) {
      return { warning: malformedWarning("scopes", "a non-empty list of strings") };
    }
    return {
      patch: { oauthScopes: scopes },
      ...(scope !== undefined && {
        warning: 'dropping "oauth.scope", since "oauth.scopes" already sets "oauthScopes".',
      }),
    };
  }
  const scopeList = typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [];
  if (scopeList.length === 0) {
    return { warning: malformedWarning("scope", "a non-empty space-separated string") };
  }
  return { patch: { oauthScopes: scopeList } };
}

/**
 * Replace a server's canonical `oauth` object with the flat fields a tool
 * reads: each mapper contributes one, and a flat field the server already sets
 * wins over its nested spelling. An `oauth` key outside `canonicalKeys`, a
 * malformed value and a non-object `oauth` are dropped, each with a warning
 * that names the key but never its value.
 */
export function flattenOauth({
  server,
  canonicalKeys,
  mappers,
  productName,
  warn,
}: {
  server: Record<string, unknown>;
  canonicalKeys: ReadonlySet<string>;
  mappers: readonly OauthFieldMapper[];
  productName: string;
  warn: (message: string) => void;
}): Record<string, unknown> {
  const { oauth, ...rest } = server;
  if (oauth === undefined) {
    return rest;
  }
  if (!isPlainObject(oauth)) {
    warn(`dropping "oauth", which must be an object to map onto ${productName}'s OAuth fields.`);
    return rest;
  }

  for (const key of Object.keys(oauth)) {
    if (!canonicalKeys.has(key)) {
      warn(`dropping ${quoteForLog(`oauth.${key}`)}, which ${productName} does not read.`);
    }
  }

  const result: Record<string, unknown> = { ...rest };
  for (const map of mappers) {
    const { patch, warning } = map({ oauth, server: rest });
    if (warning !== undefined) warn(warning);
    if (patch !== undefined) Object.assign(result, patch);
  }
  return result;
}

/**
 * For import: gather the flat `oauthClientId` and `oauthScopes` of a server
 * into a canonical `oauth` object, on top of a nested `legacyOauth` the file
 * still carries. A value of the wrong type keeps its flat spelling in `rest`.
 */
export function foldFlatOauthClient({
  server,
  legacyOauth,
}: {
  server: Record<string, unknown>;
  legacyOauth: unknown;
}): { oauth: Record<string, unknown>; rest: Record<string, unknown> } {
  const { oauthClientId, oauthScopes, ...rest } = server;
  const oauth: Record<string, unknown> = isPlainObject(legacyOauth) ? { ...legacyOauth } : {};

  if (typeof oauthClientId === "string") {
    oauth["clientId"] = oauthClientId;
  } else if (oauthClientId !== undefined) {
    rest["oauthClientId"] = oauthClientId;
  }

  if (isStringArray(oauthScopes)) {
    oauth["scopes"] = oauthScopes;
  } else if (oauthScopes !== undefined) {
    rest["oauthScopes"] = oauthScopes;
  }

  return { oauth, rest };
}
