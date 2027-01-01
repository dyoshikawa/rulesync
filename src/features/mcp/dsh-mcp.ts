import { join } from "node:path";

import {
  DSH_CORDIS_PATCH_FILE_NAME,
  DSH_MCP_CLIENT_PLUGIN_NAME,
  DSH_MCP_MANAGER_PLUGIN_NAME,
  DSH_MCP_MANAGER_ROW_ID,
  DSH_MCP_SERVER_PLUGIN_NAME,
  DSH_MCP_SERVER_ROW_ID_PREFIX,
} from "../../constants/dsh-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import { ValidationResult } from "../../types/ai-file.js";
import type { FeatureOptions } from "../../types/features.js";
import type { McpServer, McpServers } from "../../types/mcp.js";
import { getDshCordisPatchWritePaths, getDshRelativeDirPath } from "../../utils/dsh.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import {
  omitPrototypePollutionKeys,
  PROTOTYPE_POLLUTION_KEYS,
} from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isStringArray } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  collectInsertRows,
  DshJsExpression,
  hasOnlyInsertKey,
  parseCordisPatchList,
  stringifyCordisPatchList,
} from "../shared/dsh-cordis-patch.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

const DSH_GLOBAL_ONLY_MESSAGE =
  "DeepSeek Harness MCP is global-only; use --global to sync ~/.dsh/cordis.patch.yml";

/** `serverName` pattern enforced by `@deepseek-ai/dsh-mcp-client`. */
const DSH_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** Upper bound of a Node.js timer delay, which dsh enforces on its timeouts. */
const DSH_MAX_TIMER_DELAY_MS = 2_147_483_647;

const isTimerDelay = (value: unknown): boolean =>
  typeof value === "number" && value >= 1 && value <= DSH_MAX_TIMER_DELAY_MS;

/**
 * `@deepseek-ai/dsh-mcp-client` config keys with no canonical counterpart,
 * each with the check dsh's schema applies to it (a value that fails it makes
 * dsh refuse the row) and how a warning describes a valid value. They
 * round-trip through the `dsh.mcpServers` block rather than the shared
 * `mcpServers` map, so they never leak into other tools' configs.
 * `toolCallTimeoutMs` is not derived from the canonical `timeout`, whose unit
 * differs between tools.
 *
 * Listed in output order; the first four keep their original order so
 * existing rows are not rewritten.
 */
const DSH_PASSTHROUGH_FIELDS: ReadonlyArray<{
  field: string;
  isValid: (value: unknown) => boolean;
  expected: string;
}> = [
  {
    field: "toolCallTimeoutMs",
    isValid: (value) => typeof value === "number" && Number.isFinite(value),
    expected: "a number",
  },
  {
    field: "failOnStartupError",
    isValid: (value) => typeof value === "boolean",
    expected: "a boolean",
  },
  {
    field: "maxInstructionBytes",
    isValid: (value) => Number.isInteger(value) && (value as number) >= 1,
    expected: "an integer of at least 1",
  },
  { field: "reconnect", isValid: isPlainObject, expected: "an object" },
  {
    field: "startupTimeoutMs",
    isValid: isTimerDelay,
    expected: `a number from 1 to ${DSH_MAX_TIMER_DELAY_MS}`,
  },
  {
    field: "closeTimeoutMs",
    isValid: isTimerDelay,
    expected: `a number from 1 to ${DSH_MAX_TIMER_DELAY_MS}`,
  },
  {
    field: "expandTemplates",
    isValid: (value) => typeof value === "boolean",
    expected: "a boolean",
  },
  {
    field: "toolLoading",
    isValid: (value) => value === "eager" || value === "on-demand",
    expected: '"eager" or "on-demand"',
  },
  {
    field: "catalogDescriptionMaxLength",
    isValid: (value) => Number.isInteger(value) && (value as number) >= 4,
    expected: "an integer of at least 4",
  },
];

const DSH_PASSTHROUGH_FIELD_NAMES = DSH_PASSTHROUGH_FIELDS.map(({ field }) => field);

/** `credentialKey` pattern enforced by dsh's OAuth schema. */
const DSH_OAUTH_CREDENTIAL_KEY_PATTERN = /^mcp-client\//;

/**
 * The Cordis service a row's plugin must wait for when the row resolves
 * credentials (OAuth grants or `${credential:REF}` templates).
 */
const DSH_CREDENTIALS_SERVICE = "credentials";

/**
 * The namespaced canonical key that carries dsh's per-server `oauth` object
 * (`credentialKey`, `clientId`, `scope`, ...). The canonical `oauth` key
 * already carries Claude Code's `{ clientId }` object, which dsh cannot read.
 */
const DSH_OAUTH_CANONICAL_KEY = "dshOauth";

/**
 * Client config keys a server row does not have: the manager fixes them for
 * every server it connects (`expandTemplates` to `true`, the rest to dsh's
 * defaults) and ignores them on the row.
 */
const DSH_CLIENT_ONLY_FIELDS = [
  "expandTemplates",
  "failOnStartupError",
  "maxInstructionBytes",
  "catalogDescriptionMaxLength",
] as const;

/** What dsh reads as a template, well-formed or not, where templates are expanded. */
const DSH_TEMPLATE_PATTERN = /\$\{[^}]*\}/;

/**
 * Which plugin the generated rows name, selected by the `rowKind` option:
 * `client` rows connect a server by themselves, `server` rows register it with
 * the MCP manager, which lists it on the Connectors page.
 */
type DshMcpRowKind = "client" | "server";

const DshMcpFeatureOptionsSchema = v.looseObject({
  rowKind: v.optional(v.picklist(["client", "server"])),
});

function resolveRowKind(options?: FeatureOptions): DshMcpRowKind {
  const parsed = v.safeParse(DshMcpFeatureOptionsSchema, options ?? {});
  if (!parsed.success) {
    throw new Error(
      'Invalid options for the dsh mcp feature: `rowKind` must be either "client" or "server".',
    );
  }
  return parsed.data.rowKind ?? "client";
}

type DshTransport = "stdio" | "streamable-http";

type DshMcpRow = {
  id: string;
  name: typeof DSH_MCP_CLIENT_PLUGIN_NAME | typeof DSH_MCP_SERVER_PLUGIN_NAME;
  disabled?: true;
  inject?: unknown;
  config: { serverName: string } & Record<string, unknown>;
};

/** A row that has no `id` yet. */
type DshMcpRowDraft = Omit<DshMcpRow, "id">;

function isMcpClientRow(row: unknown): row is Record<string, unknown> {
  return isPlainObject(row) && row.name === DSH_MCP_CLIENT_PLUGIN_NAME;
}

function isMcpServerRow(row: unknown): row is Record<string, unknown> {
  return isPlainObject(row) && row.name === DSH_MCP_SERVER_PLUGIN_NAME;
}

/** Whether `id` is one rulesync gives the server row of `serverName`, suffixed or not. */
function isRulesyncServerRowId({ id, serverName }: { id: unknown; serverName: string }): boolean {
  const base = `${DSH_MCP_SERVER_ROW_ID_PREFIX}${serverName}`;
  return typeof id === "string" && id.startsWith(base) && /^(?:-\d+)?$/.test(id.slice(base.length));
}

/** A server row rulesync wrote. Any other one is the user's and is never changed. */
function isOwnServerRow(row: unknown): boolean {
  if (!isMcpServerRow(row)) return false;
  const serverName = getRowServerName(row);
  return serverName !== undefined && isRulesyncServerRowId({ id: row.id, serverName });
}

/** The rows rulesync owns: every client row, and the server rows it wrote. */
function isOwnedRow(row: unknown): boolean {
  return isMcpClientRow(row) || isOwnServerRow(row);
}

function getRowServerName(row: Record<string, unknown>): string | undefined {
  const config = row.config;
  return isPlainObject(config) && typeof config.serverName === "string"
    ? config.serverName
    : undefined;
}

/** An `insert` row as the later entries of the file patch it. */
type PatchedRow = {
  /** A copy of the row with the patches applied. */
  row: Record<string, unknown>;
  /** Whether rulesync owns the row, told by the row as inserted. */
  isOwned: boolean;
  /** The server name of the row as inserted. */
  insertedName: string | undefined;
};

/**
 * Every `insert` row with the `disabled` and the `config` that later entries of
 * the file patch onto it (`- id: <row>`), in the order dsh applies them. A
 * patched `config` replaces the whole one of the row. An entry that asserts
 * another plugin name does not apply.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/apps/cli/reference/README.md#profile-boot
 */
function collectPatchedRows(entries: unknown[]): PatchedRow[] {
  const rows: PatchedRow[] = [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    if (entry.insert !== undefined) {
      for (const inserted of collectInsertRows([entry])) {
        const row = { ...inserted };
        rows.push({
          row,
          isOwned: isOwnedRow(inserted),
          insertedName: getRowServerName(inserted),
        });
        if (typeof row.id === "string") byId.set(row.id, row);
      }
      continue;
    }
    const target = typeof entry.id === "string" ? byId.get(entry.id) : undefined;
    if (target === undefined || (entry.name !== undefined && entry.name !== target.name)) continue;
    if (Object.hasOwn(entry, "disabled")) target.disabled = entry.disabled;
    if (Object.hasOwn(entry, "config")) target.config = entry.config;
  }
  return rows;
}

/**
 * The server rows the user wrote, patched, each with the name it claims. When
 * the patched `config` has no readable name (a `!!js` expression), that is the
 * name the row was inserted with.
 */
function collectUserServerRows(
  entries: unknown[],
): { row: Record<string, unknown>; serverName: string | undefined }[] {
  return collectPatchedRows(entries)
    .filter(({ row, isOwned }) => isMcpServerRow(row) && !isOwned)
    .map(({ row, insertedName }) => ({ row, serverName: getRowServerName(row) ?? insertedName }));
}

function getCredentialKey(row: Record<string, unknown>): unknown {
  return isPlainObject(row.config) && isPlainObject(row.config.oauth)
    ? row.config.oauth.credentialKey
    : undefined;
}

/** What a server holds in dsh once the file's patches are applied. */
type ServerClaim = {
  /** The id of the row that makes the claim, if it has one yet. */
  rowId: unknown;
  serverName: string;
  credentialKey: unknown;
  isDisabled: boolean;
};

function toServerClaim(row: Record<string, unknown>, serverName: string): ServerClaim {
  return {
    rowId: row.id,
    serverName: getRowServerName(row) ?? serverName,
    credentialKey: getCredentialKey(row),
    isDisabled: row.disabled === true,
  };
}

/** A row of Rulesync's own that clashes with another by the name a patch gives it. */
type RenamedRow = { serverName: string; rowId: unknown; patchedName: string; nextId: string };

/** A server to write, with what it claims in dsh. */
type ClaimedDraft = {
  draft: DshMcpRowDraft;
  claim: ServerClaim;
  /** Whether it stays the client row it is, see {@link hasPatchedClientRow}. */
  staysClientRow: boolean;
  /**
   * What the patches made of a row the file no longer has: each entry that
   * targets an id only this server's row can have had.
   */
  formerClaims: ServerClaim[];
  /**
   * The id the server would get in the next run if its row was removed now and
   * the file did not tell then that the row was this server's.
   */
  nextId: string | undefined;
};

/**
 * Whether the row the server keeps, the first of its own, is a client row that
 * another patch entry targets by an id a server row would not keep. It stays a
 * client row, or the patch would be lost.
 */
function hasPatchedClientRow({
  serverName,
  entries,
}: {
  serverName: string;
  entries: unknown[];
}): boolean {
  const row = collectInsertRows(entries).find(
    (other) => isOwnedRow(other) && getRowServerName(other) === serverName,
  );
  return (
    isMcpClientRow(row) &&
    typeof row.id === "string" &&
    !isRulesyncServerRowId({ id: row.id, serverName }) &&
    entries.some((entry) => isPlainObject(entry) && entry.id === row.id)
  );
}

/**
 * Each of `drafts` with what it claims if it is written as a server row, told
 * from the file as it would then be. A row keeps its id where it can, also one
 * that is a client row for now, so an entry that patches its `config` replaces
 * the one written now too, name and credential key included.
 */
function collectClaims({
  drafts,
  entries,
}: {
  drafts: DshMcpRowDraft[];
  entries: unknown[];
}): ClaimedDraft[] {
  const serverNames = drafts.map((draft) => draft.config.serverName);
  const existing = collectInsertRows(entries);
  const clientRowNames = new Set(
    serverNames.filter((serverName) => hasPatchedClientRow({ serverName, entries })),
  );
  const ids = assignRowIds({
    serverNames,
    serverRowNames: new Set(serverNames.filter((name) => !clientRowNames.has(name))),
    entries,
  });
  const toRow = ({ inject: _inject, ...draft }: DshMcpRowDraft, id: string): DshMcpRow => ({
    ...draft,
    id,
    name: clientRowNames.has(draft.config.serverName)
      ? DSH_MCP_CLIENT_PLUGIN_NAME
      : DSH_MCP_SERVER_PLUGIN_NAME,
  });
  const written = replaceOwnedRows(
    entries,
    drafts.map((draft) => toRow(draft, ids.get(draft.config.serverName) ?? "")),
  );
  const patched = new Map(
    collectPatchedRows(written)
      .filter(({ isOwned }) => isOwned)
      .map(({ row, insertedName }) => [insertedName, row]),
  );

  const existingNames = new Set(existing.filter(isOwnedRow).map(getRowServerName));
  const patches = entries.filter((entry) => isPlainObject(entry) && entry.insert === undefined);
  const patchedIds = new Set(patches.map((entry) => isPlainObject(entry) && entry.id));
  /** The patched ids that only the server's row can have had, and its next free id. */
  const collectFormerIds = (serverName: string): { formerIds: string[]; freeId: string } => {
    // The rows the file keeps, beside that of the server itself.
    const keptIds = new Set(
      existing
        .filter((row) => {
          const name = getRowServerName(row);
          return (
            !isOwnedRow(row) ||
            (name !== undefined && name !== serverName && serverNames.includes(name))
          );
        })
        .map((row) => row.id),
    );
    // A suffixed id is only given once all before it are taken, so that of any
    // other patch entry, such as one left from a server named `a-2`, is not a
    // former id of `a`.
    const base = `${DSH_MCP_SERVER_ROW_ID_PREFIX}${serverName}`;
    const formerIds: string[] = [];
    let id = base;
    for (let suffix = 2; keptIds.has(id) || patchedIds.has(id); suffix++) {
      if (
        !keptIds.has(id) &&
        !serverNames.some(
          (name) => name !== serverName && id === `${DSH_MCP_SERVER_ROW_ID_PREFIX}${name}`,
        )
      ) {
        formerIds.push(id);
      }
      id = `${base}-${suffix}`;
    }
    return { formerIds, freeId: id };
  };
  return drafts.map((draft) => {
    const { serverName } = draft.config;
    const { formerIds, freeId } = collectFormerIds(serverName);
    const hasRow = existingNames.has(serverName);
    return {
      draft,
      claim: toServerClaim(patched.get(serverName) ?? draft, serverName),
      staysClientRow: clientRowNames.has(serverName),
      nextId: hasRow && !formerIds.includes(ids.get(serverName) ?? "") ? freeId : undefined,
      formerClaims: (hasRow ? [] : formerIds)
        .flatMap((id) => collectPatchedRows([{ insert: [toRow(draft, id)] }, ...patches]))
        .map(({ row }) => toServerClaim(row, serverName)),
    };
  });
}

/**
 * The entries of the MCP manager's own `servers` map this file declares, in a
 * manager row or in an entry that targets the row of the shipped profiles. They
 * share one namespace of names and OAuth credential keys with server rows.
 */
function collectManagerServers(entries: unknown[]): Map<string, Record<string, unknown>> {
  const rows = collectPatchedRows(entries).map(({ row }) => row);
  const configs = rows
    .filter((row) => row.name === DSH_MCP_MANAGER_PLUGIN_NAME && row.disabled !== true)
    .map((row) => row.config);
  if (!rows.some((row) => row.id === DSH_MCP_MANAGER_ROW_ID)) {
    // Each patch replaces the whole config, so only the last one counts.
    const patch = entries.findLast(
      (entry) =>
        isPlainObject(entry) &&
        entry.insert === undefined &&
        entry.id === DSH_MCP_MANAGER_ROW_ID &&
        Object.hasOwn(entry, "config"),
    );
    if (isPlainObject(patch)) configs.push(patch.config);
  }
  const servers = new Map<string, Record<string, unknown>>();
  for (const config of configs) {
    if (!isPlainObject(config) || !isPlainObject(config.servers)) continue;
    for (const [name, server] of Object.entries(config.servers)) {
      if (isPlainObject(server)) servers.set(name, server);
    }
  }
  return servers;
}

/**
 * Keep the row-level `inject` of the row being replaced: rows are rewritten
 * whole, but `inject` (the services the plugin waits for) is the user's
 * deployment wiring, not part of the server definition. When the new row needs
 * the credentials service, a list gains `credentials` and a plain object map
 * gains `credentials: {}`; any other form (such as a `!!js` expression) is
 * kept as is, with a warning that it may not inject credentials.
 *
 * A `credentials` entry added here is never removed later, even when the row
 * stops needing it: once written it cannot be told apart from one the user
 * added by hand.
 */
function withExistingInject({
  existing,
  replacement,
  logger,
}: {
  existing: Record<string, unknown>;
  replacement: DshMcpRow;
  logger?: Logger;
}): DshMcpRow {
  const existingInject = existing.inject;
  if (existingInject === undefined) return replacement;
  const { inject: required, config, ...head } = replacement;
  let inject: unknown = existingInject;
  if (required !== undefined) {
    if (Array.isArray(existingInject)) {
      if (!existingInject.includes(DSH_CREDENTIALS_SERVICE)) {
        inject = [...existingInject, DSH_CREDENTIALS_SERVICE];
      }
    } else if (isPlainObject(existingInject)) {
      if (!Object.hasOwn(existingInject, DSH_CREDENTIALS_SERVICE)) {
        inject = { ...existingInject, [DSH_CREDENTIALS_SERVICE]: {} };
      }
    } else {
      warnWithFallback(
        logger,
        `DeepSeek Harness MCP server ${quoteValueForWarning(config.serverName)}: keeping the ` +
          `existing row's inject, which is neither a list nor a map, so it may not inject the ` +
          `credentials service its OAuth or credential templates need.`,
      );
    }
  }
  return { ...head, inject, config };
}

/**
 * Replace every row rulesync owns, of either kind, with `rows`, leaving all
 * other patch entries and rows untouched. A server that already had a row is
 * written where that row stood, so it stays in the same entry (an `insert`
 * into a group keeps inserting into that group) and any later patch that
 * targets it by `id` still follows it. Rows of servers that are gone are
 * removed; an entry left with an empty `insert` loses that key, and is dropped
 * only if `insert` was its sole key. New servers are appended to the first
 * plain top-level `insert` entry, or to a new one at the end of the file.
 */
function replaceOwnedRows(entries: unknown[], rows: DshMcpRow[], logger?: Logger): unknown[] {
  const pending = new Map(rows.map((row) => [row.config.serverName, row]));
  const result: unknown[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry) || !Array.isArray(entry.insert) || !entry.insert.some(isOwnedRow)) {
      result.push(entry);
      continue;
    }
    const insert: unknown[] = [];
    for (const row of entry.insert) {
      if (!isPlainObject(row) || !isOwnedRow(row)) {
        insert.push(row);
        continue;
      }
      const serverName = getRowServerName(row);
      const replacement = serverName === undefined ? undefined : pending.get(serverName);
      if (serverName !== undefined && replacement !== undefined) {
        insert.push(withExistingInject({ existing: row, replacement, logger }));
        pending.delete(serverName);
      }
    }
    if (insert.length > 0) {
      result.push({ ...entry, insert });
    } else if (!hasOnlyInsertKey(entry)) {
      const { insert: _removed, ...rest } = entry;
      result.push(rest);
    }
  }

  const remaining = [...pending.values()];
  if (remaining.length === 0) return result;
  const targetIndex = result.findIndex(
    (entry) => isPlainObject(entry) && Array.isArray(entry.insert) && hasOnlyInsertKey(entry),
  );
  const target = result[targetIndex];
  if (isPlainObject(target) && Array.isArray(target.insert)) {
    result[targetIndex] = { ...target, insert: [...target.insert, ...remaining] };
  } else {
    result.push({ insert: remaining });
  }
  return result;
}

/**
 * Assign each server a row `id`: the id of its existing row when there is one
 * (other patch layers target rows by `id`), otherwise `mcp-<name>`, suffixed
 * when that would collide with an id already in the file.
 *
 * A server row is `rulesync-mcp-<name>` instead, the id that marks it as
 * rulesync's, so it reuses an existing id only when that is one already.
 */
function assignRowIds({
  serverNames,
  serverRowNames,
  entries,
}: {
  serverNames: string[];
  /** The servers written as server rows. */
  serverRowNames: ReadonlySet<string>;
  entries: unknown[];
}): Map<string, string> {
  // Ids of other plugins' rows are never taken over.
  const usedIds = new Set<string>();
  for (const row of collectInsertRows(entries)) {
    if (!isOwnedRow(row) && typeof row.id === "string") usedIds.add(row.id);
  }
  const existingIds = new Map<string, string>();
  for (const row of collectInsertRows(entries).filter(isOwnedRow)) {
    const serverName = getRowServerName(row);
    if (
      serverName === undefined ||
      !serverNames.includes(serverName) ||
      existingIds.has(serverName) ||
      typeof row.id !== "string" ||
      usedIds.has(row.id) ||
      (serverRowNames.has(serverName) && !isRulesyncServerRowId({ id: row.id, serverName }))
    ) {
      continue;
    }
    existingIds.set(serverName, row.id);
    usedIds.add(row.id);
  }
  // Ids targeted by top-level patch entries are reserved only for fresh ids: a
  // reused id is expected to be targeted (that is why it is kept), but a new
  // row must not silently pick up a patch meant for something else.
  for (const entry of entries) {
    if (isPlainObject(entry) && typeof entry.id === "string") usedIds.add(entry.id);
  }
  const ids = new Map(existingIds);
  for (const serverName of serverNames) {
    if (ids.has(serverName)) continue;
    const prefix = serverRowNames.has(serverName) ? DSH_MCP_SERVER_ROW_ID_PREFIX : "mcp-";
    const base = `${prefix}${serverName}`;
    let id = base;
    for (let suffix = 2; usedIds.has(id); suffix++) id = `${base}-${suffix}`;
    usedIds.add(id);
    ids.set(serverName, id);
  }
  return ids;
}

function resolveDshTransport(
  server: McpServer,
): DshTransport | { unsupported: string } | undefined {
  const candidate = server.type ?? server.transport;
  if (candidate === "stdio" || candidate === "local") return "stdio";
  if (candidate === "http" || candidate === "streamable-http") return "streamable-http";
  if (candidate !== undefined) return { unsupported: candidate };
  if (server.command !== undefined) return "stdio";
  const url = server.url ?? server.httpUrl;
  if (typeof url === "string") {
    return /^wss?:\/\//i.test(url) ? { unsupported: "ws" } : "streamable-http";
  }
  return undefined;
}

function copyPassthroughFields({
  source,
  target,
  serverName,
  logger,
}: {
  source: Record<string, unknown>;
  target: Record<string, unknown>;
  serverName: string;
  logger?: Logger;
}): boolean {
  let copied = false;
  for (const { field, isValid, expected } of DSH_PASSTHROUGH_FIELDS) {
    const value = source[field];
    if (value === undefined) continue;
    if (!isValid(value)) {
      warnWithFallback(
        logger,
        `DeepSeek Harness MCP server ${quoteValueForWarning(serverName)}: dropping ${field} ` +
          `${quoteValueForWarning(value)}, as it must be ${expected}.`,
      );
      continue;
    }
    target[field] = isPlainObject(value)
      ? omitPrototypePollutionKeys(structuredClone(value))
      : value;
    copied = true;
  }
  return copied;
}

function hasAuthorizationHeader(headers: unknown): boolean {
  return isPlainObject(headers) && Object.keys(headers).some((key) => /^authorization$/i.test(key));
}

/**
 * dsh's `oauth` object for a row, or `undefined` when there is none or it
 * cannot be written: dsh accepts it only on a Streamable HTTP entry and
 * refuses it beside an `Authorization` header.
 */
function resolveDshOauth({
  oauth,
  config,
  serverName,
  logger,
}: {
  oauth: unknown;
  config: Record<string, unknown>;
  serverName: string;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  if (oauth === undefined) return undefined;
  const drop = (reason: string): undefined => {
    warnWithFallback(
      logger,
      `DeepSeek Harness MCP server ${quoteValueForWarning(serverName)}: dropping its OAuth settings, ${reason}.`,
    );
    return undefined;
  };
  if (!isPlainObject(oauth)) return drop("as it must be an object");
  if (
    typeof oauth.credentialKey !== "string" ||
    !DSH_OAUTH_CREDENTIAL_KEY_PATTERN.test(oauth.credentialKey)
  ) {
    return drop('as its credentialKey must be a string starting with "mcp-client/"');
  }
  if (
    oauth.clientId !== undefined &&
    (typeof oauth.clientId !== "string" || !/\S/.test(oauth.clientId))
  ) {
    return drop("as its clientId must be a non-blank string");
  }
  if (oauth.scope !== undefined && typeof oauth.scope !== "string") {
    return drop("as its scope must be a string");
  }
  for (const field of ["requestTimeoutMs", "authorizationTimeoutMs"] as const) {
    if (oauth[field] !== undefined && !isTimerDelay(oauth[field])) {
      return drop(`as its ${field} must be a number from 1 to ${DSH_MAX_TIMER_DELAY_MS}`);
    }
  }
  if (config.transport !== "streamable-http") {
    return drop("as dsh supports OAuth only on Streamable HTTP servers");
  }
  if (hasAuthorizationHeader(config.headers)) {
    return drop("as dsh refuses OAuth beside an Authorization header");
  }
  return omitPrototypePollutionKeys(structuredClone(oauth));
}

/** Transport-specific config fields, or the reason the server cannot be written. */
function buildStdioFields(server: McpServer): Record<string, unknown> | string {
  const [command, ...commandArgs] = Array.isArray(server.command)
    ? server.command
    : [server.command];
  if (typeof command !== "string" || command === "") return "it has no command";
  const fields: Record<string, unknown> = { command };
  const args = [...commandArgs, ...(server.args ?? [])];
  if (args.length > 0) fields.args = args;
  if (isPlainObject(server.env)) fields.env = omitPrototypePollutionKeys(server.env);
  if (typeof server.cwd === "string") fields.cwd = server.cwd;
  return fields;
}

function buildStreamableHttpFields(server: McpServer): Record<string, unknown> | string {
  const url = server.url ?? server.httpUrl;
  if (typeof url !== "string" || url === "") return "it has no URL";
  const fields: Record<string, unknown> = { url };
  if (isPlainObject(server.headers)) fields.headers = omitPrototypePollutionKeys(server.headers);
  return fields;
}

function convertServerToDshRow({
  name,
  server,
  rawServer,
  logger,
}: {
  name: string;
  server: McpServer;
  /** The server as authored, which still carries the stripped `dshOauth`. */
  rawServer: unknown;
  logger?: Logger;
}): DshMcpRowDraft | null {
  const skip = (reason: string): null => {
    warnWithFallback(
      logger,
      `DeepSeek Harness MCP: skipping ${quoteValueForWarning(name)} because ${reason}.`,
    );
    return null;
  };
  if (!DSH_SERVER_NAME_PATTERN.test(name)) {
    return skip("dsh requires server names to match [A-Za-z0-9_-]{1,32}");
  }
  const transport = resolveDshTransport(server);
  if (transport === undefined) return skip("it has neither a command nor a URL");
  if (typeof transport === "object") {
    return skip(
      `it uses the "${transport.unsupported}" transport, which dsh does not implement ` +
        `(only stdio and streamable-http)`,
    );
  }

  const fields =
    transport === "stdio" ? buildStdioFields(server) : buildStreamableHttpFields(server);
  if (typeof fields === "string") return skip(fields);

  const config: DshMcpRow["config"] = { serverName: name, transport, ...fields };
  copyPassthroughFields({
    source: server as Record<string, unknown>,
    target: config,
    serverName: name,
    logger,
  });
  const oauth = resolveDshOauth({
    oauth: isPlainObject(rawServer) ? rawServer[DSH_OAUTH_CANONICAL_KEY] : undefined,
    config,
    serverName: name,
    logger,
  });
  if (oauth !== undefined) config.oauth = oauth;

  return {
    name: DSH_MCP_CLIENT_PLUGIN_NAME,
    ...(server.disabled === true && { disabled: true }),
    // dsh resolves OAuth grants and credential templates through the
    // credentials service, so the plugin must wait for it at startup.
    ...((oauth !== undefined || config.expandTemplates === true) && {
      inject: [DSH_CREDENTIALS_SERVICE],
    }),
    config,
  };
}

/** Whether a string dsh reads templates from holds one. */
function hasTemplate(config: Record<string, unknown>): boolean {
  const { command, args, env, cwd, url, headers } = config;
  return [command, args, env, cwd, url, headers]
    .flatMap((value) => (isPlainObject(value) ? Object.values(value) : value))
    .some((value) => typeof value === "string" && DSH_TEMPLATE_PATTERN.test(value));
}

/**
 * Why a server row could not do the same as the client row `draft`, or
 * `undefined` when it can. A credential key in `usedCredentialKeys` belongs to
 * another server of the manager, which refuses a second one.
 */
function findServerRowObstacle({
  draft,
  claim,
  entries,
  managerServers,
  usedCredentialKeys,
}: {
  draft: DshMcpRowDraft;
  claim: ServerClaim;
  entries: unknown[];
  managerServers: ReadonlyMap<string, unknown>;
  usedCredentialKeys: ReadonlySet<unknown>;
}): string | undefined {
  const { config } = draft;
  // The manager always starts a server without failing on a startup error.
  const field = DSH_CLIENT_ONLY_FIELDS.find(
    (name) =>
      name !== "expandTemplates" &&
      config[name] !== undefined &&
      !(name === "failOnStartupError" && config[name] === false),
  );
  if (field !== undefined) return `a server row has no ${field}`;
  if (config.expandTemplates !== true && hasTemplate(config)) {
    return (
      "it holds a ${...} that a server row would read as a credential template " +
      "(set expandTemplates to true if it is one)"
    );
  }
  if (!claim.isDisabled && managerServers.has(claim.serverName)) {
    return "the manager's `servers` map holds its name, switched off";
  }
  if (!claim.isDisabled && usedCredentialKeys.has(claim.credentialKey)) {
    return "its dshOauth.credentialKey belongs to another server of the manager";
  }
  for (const entry of entries) {
    if (!isPlainObject(entry) || !Array.isArray(entry.insert)) continue;
    const existing = entry.insert.find(
      (row) => isMcpClientRow(row) && getRowServerName(row) === config.serverName,
    );
    if (existing === undefined) continue;
    // The manager serves the whole host, a client row only the group it is in.
    if (entry.id !== undefined) return "its row is inserted into a group";
  }
  if (hasPatchedClientRow({ serverName: config.serverName, entries })) {
    return "another patch entry targets its row by id, which a server row would not keep";
  }
  return undefined;
}

/**
 * `drafts` as server rows, except those a server row could not do the same as:
 * they stay client rows, with a warning, rather than lose a setting.
 */
function toServerRows({
  drafts,
  entries,
  logger,
}: {
  drafts: DshMcpRowDraft[];
  entries: unknown[];
  logger?: Logger;
}): DshMcpRowDraft[] {
  const managerServers = collectManagerServers(entries);
  const usedCredentialKeys = new Set<unknown>(
    [
      ...collectUserServerRows(entries)
        .map(({ row }) => row)
        .filter((row) => row.disabled !== true),
      ...[...managerServers.values()].map((config) => ({ config })),
    ]
      .map(getCredentialKey)
      .filter((key) => key !== undefined),
  );
  const claimed = collectClaims({ drafts, entries });
  // A key that a patch gives a row stays with that row, wherever it stands.
  const patchedKeys = new Map<unknown, DshMcpRowDraft>();
  for (const { draft, claim, staysClientRow } of claimed) {
    const { credentialKey, isDisabled } = claim;
    if (
      !staysClientRow &&
      credentialKey !== undefined &&
      !isDisabled &&
      credentialKey !== getCredentialKey(draft) &&
      !patchedKeys.has(credentialKey)
    ) {
      patchedKeys.set(credentialKey, draft);
    }
  }
  return claimed.map(({ draft, claim }) => {
    const { credentialKey } = claim;
    const holder = patchedKeys.get(credentialKey);
    const obstacle = findServerRowObstacle({
      draft,
      claim,
      entries,
      managerServers,
      usedCredentialKeys:
        holder === undefined || holder === draft
          ? usedCredentialKeys
          : new Set([...usedCredentialKeys, credentialKey]),
    });
    if (obstacle !== undefined) {
      warnWithFallback(
        logger,
        `DeepSeek Harness MCP server ${quoteValueForWarning(draft.config.serverName)}: writing a ` +
          `${DSH_MCP_CLIENT_PLUGIN_NAME} row despite \`rowKind: "server"\`, because ${obstacle}.`,
      );
      return draft;
    }
    if (credentialKey !== undefined && !claim.isDisabled) {
      usedCredentialKeys.add(credentialKey);
    }
    // The manager resolves credentials itself, so the row needs no `inject`.
    const { inject: _inject, config, ...head } = draft;
    const serverConfig: DshMcpRow["config"] = { ...config };
    for (const field of DSH_CLIENT_ONLY_FIELDS) delete serverConfig[field];
    return { ...head, name: DSH_MCP_SERVER_PLUGIN_NAME, config: serverConfig };
  });
}

/**
 * `drafts` without the servers the user declares in the same file, in a server
 * row Rulesync did not write or in the manager's `servers` map: dsh refuses the
 * second declaration of a name, and that one is not rulesync's to replace. A
 * disabled row does not claim the name of an enabled server.
 *
 * With client rows, a server that already has one keeps it, and one that only
 * the manager declares is written, as always. A client row that is disabled
 * stays so: it may have been switched off in favor of the user's row, whose
 * settings an import brings in as an enabled server.
 *
 * `renamedRows` are rows left out for the name a patch gives them that would be
 * back under `nextId` in the next run, as their own id does not tell then that
 * they were left out.
 */
function withoutUserDeclaredServers({
  drafts,
  entries,
  rowKind,
}: {
  drafts: DshMcpRowDraft[];
  entries: unknown[];
  rowKind: DshMcpRowKind;
}): { drafts: DshMcpRowDraft[]; renamedRows: RenamedRow[]; warnings: string[] } {
  const warnings: string[] = [];
  const renamedRows: RenamedRow[] = [];
  const leaveOut = ({ draft, claim, nextId }: ClaimedDraft): [] => {
    const { serverName } = draft.config;
    if (nextId !== undefined && claim.serverName !== serverName) {
      renamedRows.push({ serverName, rowId: claim.rowId, patchedName: claim.serverName, nextId });
    }
    return [];
  };
  const rows = collectInsertRows(entries);
  const userRows = collectUserServerRows(entries);
  const managerServers = collectManagerServers(entries);
  const claimed: ClaimedDraft[] =
    rowKind === "server"
      ? collectClaims({ drafts, entries })
      : drafts.map((draft) => ({
          draft,
          claim: toServerClaim(draft, draft.config.serverName),
          staysClientRow: false,
          formerClaims: [],
          nextId: undefined,
        }));
  /** What the user declares under the name of `claim`, or `undefined`. */
  const findDeclaration = (draft: DshMcpRowDraft, claim: ServerClaim) => {
    const userRow = userRows.find(
      ({ row, serverName }) =>
        serverName === claim.serverName &&
        (row.disabled !== true || (draft.disabled === true && claim.isDisabled)),
    )?.row;
    if (userRow !== undefined) {
      return {
        userRow,
        text: `the ${DSH_MCP_SERVER_PLUGIN_NAME} row ${quoteValueForWarning(userRow.id)}, which Rulesync did not write,`,
      };
    }
    // An entry the manager has switched off is left to `findServerRowObstacle`.
    const managerServer = managerServers.get(claim.serverName);
    return !claim.isDisabled && managerServer !== undefined && managerServer.enabled !== false
      ? { userRow, text: `the \`servers\` map of ${DSH_MCP_MANAGER_PLUGIN_NAME}` }
      : undefined;
  };
  const undeclared = claimed.flatMap((current): ClaimedDraft[] => {
    const { draft, claim } = current;
    const { serverName } = draft.config;
    const declaration = findDeclaration(draft, claim);
    // A row left out for its patched name must not come back under a new id.
    const clash = [
      ...current.formerClaims.filter((former) => former.serverName !== serverName),
      claim,
    ].find((candidate) => findDeclaration(draft, candidate) !== undefined);
    if (clash === undefined) return [current];
    if (clash.serverName !== serverName) {
      // Without its row, a server whose row id does not say that it was the
      // server's would come back in the next run, so that row is kept.
      warnings.push(
        `DeepSeek Harness MCP server ${quoteValueForWarning(serverName)}: ` +
          `${current.staysClientRow ? "dsh refuses a second declaration of a name, and" : "not writing it, because"} ` +
          `the patch entry with the id ${quoteValueForWarning(clash.rowId)} gives its row the name ` +
          `${quoteValueForWarning(clash.serverName)}, and ${findDeclaration(draft, clash)?.text} ` +
          `already declares that one. Remove either of the two.`,
      );
      return current.staysClientRow ? [current] : leaveOut(current);
    }
    if (declaration === undefined) return [current];
    const { userRow } = declaration;
    const clientRow = rows.find(
      (row) => isMcpClientRow(row) && getRowServerName(row) === serverName,
    );
    const keep = rowKind === "client" && (userRow === undefined || clientRow !== undefined);
    warnings.push(
      `DeepSeek Harness MCP server ${quoteValueForWarning(serverName)}: ` +
        `${keep ? "dsh refuses a second declaration of this name, and" : "not writing it, because"} ` +
        `${declaration.text} already declares it. Remove that one to let Rulesync manage the server.`,
    );
    if (!keep) return [];
    if (userRow === undefined || clientRow?.disabled !== true) return [current];
    const { name, ...rest } = draft;
    return [{ ...current, draft: { name, disabled: true as const, ...rest } }];
  });
  // The patch is the user's, so the server that has the name by it keeps it.
  const renamed = undeclared.filter(
    ({ draft, claim }) => claim.serverName !== draft.config.serverName && !claim.isDisabled,
  );
  const kept = undeclared.flatMap((current) => {
    const { draft, claim, formerClaims } = current;
    const { serverName } = draft.config;
    // Of two renamed rows the first one keeps the name.
    const rivals = renamed.includes(current) ? renamed.slice(0, renamed.indexOf(current)) : renamed;
    for (const { serverName: claimedName } of [...formerClaims, claim]) {
      const holder = rivals.find((other) => other.claim.serverName === claimedName);
      if (holder === undefined) continue;
      const keep = current.staysClientRow && claimedName !== serverName;
      warnings.push(
        `DeepSeek Harness MCP server ${quoteValueForWarning(serverName)}: ` +
          `${keep ? "dsh refuses a second declaration of a name, and" : "not writing it, because"} ` +
          `another patch entry gives the row of ${quoteValueForWarning(holder.draft.config.serverName)} ` +
          `the name ${quoteValueForWarning(claimedName)}. Remove that entry's config to have both.`,
      );
      return keep ? [draft] : leaveOut(current);
    }
    return [draft];
  });
  return { drafts: kept, renamedRows, warnings };
}

/**
 * {@link withoutUserDeclaredServers}, with the rows it would only leave out for
 * one run written under the id of the next one at once, which no patch renames.
 */
function resolveNameClashes({
  drafts,
  entries,
  rowKind,
  logger,
}: {
  drafts: DshMcpRowDraft[];
  entries: unknown[];
  rowKind: DshMcpRowKind;
  logger?: Logger;
}): { drafts: DshMcpRowDraft[]; entries: unknown[] } {
  let current = entries;
  for (;;) {
    const result = withoutUserDeclaredServers({ drafts, entries: current, rowKind });
    // One at a time, as it can change what the others clash with. This ends, as
    // the new id is one that no patch entry targets.
    const [renamed] = result.renamedRows;
    if (renamed === undefined) {
      for (const warning of result.warnings) warnWithFallback(logger, warning);
      return { drafts: result.drafts, entries: current };
    }
    const { serverName, rowId, patchedName, nextId } = renamed;
    warnWithFallback(
      logger,
      `DeepSeek Harness MCP server ${quoteValueForWarning(serverName)}: giving its row the id ` +
        `${quoteValueForWarning(nextId)}, because the patch entry with the id ` +
        `${quoteValueForWarning(rowId)} gives it the name ${quoteValueForWarning(patchedName)}, ` +
        `which another server has. That entry no longer applies to it.`,
    );
    current = current.map((entry) =>
      isPlainObject(entry) && Array.isArray(entry.insert)
        ? {
            ...entry,
            insert: entry.insert.map((row) =>
              isPlainObject(row) &&
              isOwnedRow(row) &&
              row.id === rowId &&
              getRowServerName(row) === serverName
                ? { ...row, id: nextId }
                : row,
            ),
          }
        : entry,
    );
  }
}

/**
 * Say that server rows need the MCP manager, when this run adds one. The
 * manager row is not added: the home patch layer applies to every profile, and
 * in those that load the manager already a second row would replace theirs,
 * with the servers configured in it, or load a second manager.
 */
function warnServerRowsNeedManager({
  rows,
  entries,
  logger,
}: {
  rows: DshMcpRow[];
  entries: unknown[];
  logger?: Logger;
}): void {
  const existing = collectInsertRows(entries);
  if (
    collectPatchedRows(entries).some(
      ({ row }) => row.name === DSH_MCP_MANAGER_PLUGIN_NAME && row.disabled !== true,
    )
  ) {
    return;
  }
  const known = new Set(existing.filter(isOwnServerRow).map(getRowServerName));
  if (
    !rows.some(
      (row) => row.name === DSH_MCP_SERVER_PLUGIN_NAME && !known.has(row.config.serverName),
    )
  ) {
    return;
  }
  warnWithFallback(
    logger,
    `DeepSeek Harness MCP: ${DSH_MCP_SERVER_PLUGIN_NAME} rows connect only in a profile that loads ` +
      `${DSH_MCP_MANAGER_PLUGIN_NAME}. The web, desktop and sdk profiles do; in any other, such as ` +
      `acp or headless, add that row to the profile's own cordis.patch.yml, or the servers stay pending.`,
  );
}

/** String-valued map entries only: a `!!js` expression has no canonical form. */
function copyStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!PROTOTYPE_POLLUTION_KEYS.has(key) && typeof entry === "string") {
      result[key] = entry;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * The first field that decides what a row runs, or whether or how it runs, and
 * is (or, for `reconnect` and `oauth`, contains) a `!!js` expression. Such a row has no faithful canonical form, so import
 * skips it instead of carrying a server with a hole in it. A `!!js` value in
 * `env` or `headers` only drops that one entry.
 */
function findJsExpressionField(row: Record<string, unknown>): string | undefined {
  if (row.disabled instanceof DshJsExpression) return "disabled";
  const config = row.config;
  if (!isPlainObject(config)) return undefined;
  for (const field of ["transport", "command", "url", "cwd"] as const) {
    if (config[field] instanceof DshJsExpression) return field;
  }
  if (Array.isArray(config.args) && config.args.some((arg) => arg instanceof DshJsExpression)) {
    return "args";
  }
  return [...DSH_PASSTHROUGH_FIELD_NAMES, "oauth"].find((field) =>
    containsJsExpression(config[field]),
  );
}

function containsJsExpression(value: unknown): boolean {
  if (value instanceof DshJsExpression) return true;
  if (Array.isArray(value)) return value.some(containsJsExpression);
  return isPlainObject(value) && Object.values(value).some(containsJsExpression);
}

/** What cannot be imported and why, or `undefined` for a row that can or that declares no server. */
function findImportObstacle({ row, insertedName }: PatchedRow): string | undefined {
  const config = row.config;
  const because = (label: unknown, reason: string) =>
    `${quoteValueForWarning(label)} because ${reason}, which has no rulesync equivalent`;
  if (config instanceof DshJsExpression) {
    return `the row ${because(row.id, "its `config` is a !!js expression")}`;
  }
  if (insertedName !== undefined && (!isPlainObject(config) || config.serverName === undefined)) {
    return (
      `the row ${quoteValueForWarning(row.id)} because a patch entry replaces its \`config\` ` +
      "with one that has no `serverName`"
    );
  }
  if (!isPlainObject(config)) return undefined;
  if (config.serverName instanceof DshJsExpression) {
    return `the row ${because(row.id, "its `serverName` is a !!js expression")}`;
  }
  const name = getRowServerName(row);
  if (name === undefined || PROTOTYPE_POLLUTION_KEYS.has(name)) return undefined;
  const jsField = findJsExpressionField(row);
  if (jsField !== undefined) return because(name, `its \`${jsField}\` holds a !!js expression`);
  // dsh does not start such a row, so importing it would switch the server on.
  if (isMcpServerRow(row) && config.enabled !== undefined) {
    return because(name, "it is a server row that sets `enabled`");
  }
  return undefined;
}

/**
 * A server row's config as the client reads it: without the fields the manager
 * ignores, and with `expandTemplates` where its expansion makes a difference.
 */
function toClientConfig(config: Record<string, unknown>): Record<string, unknown> {
  const result = { ...config };
  for (const field of DSH_CLIENT_ONLY_FIELDS) delete result[field];
  if (hasTemplate(config)) result.expandTemplates = true;
  return result;
}

/**
 * The rows of both kinds to import. Of a server declared by both, only one row
 * can run: the client row counts unless it alone is disabled, in the row or by
 * a patch entry that targets it.
 */
function collectImportRows(entries: unknown[]): PatchedRow[] {
  const patchedRows = collectPatchedRows(entries);
  const rows = patchedRows.map(({ row }) => row);
  const clientRows = new Map(
    rows.filter(isMcpClientRow).map((row) => [getRowServerName(row), row] as const),
  );
  const serverRows = new Map(
    rows
      .filter((row) => isMcpServerRow(row) && getRowServerName(row) !== undefined)
      .map((row) => [getRowServerName(row), row] as const),
  );
  return patchedRows.filter(({ row }) => {
    if (!isMcpClientRow(row) && !isMcpServerRow(row)) return false;
    const clientRow = clientRows.get(getRowServerName(row));
    const serverRow = serverRows.get(getRowServerName(row));
    if (clientRow === undefined || serverRow === undefined) return true;
    const importsServerRow = clientRow.disabled === true && serverRow.disabled !== true;
    return isMcpServerRow(row) === importsServerRow;
  });
}

function convertRowsFromDsh(
  entries: unknown[],
  logger?: Logger,
): {
  mcpServers: McpServers;
  dshOverrides: McpServers;
} {
  const mcpServers: McpServers = {};
  const dshOverrides: McpServers = {};
  for (const patchedRow of collectImportRows(entries)) {
    const { row, isOwned } = patchedRow;
    const obstacle = findImportObstacle(patchedRow);
    if (obstacle !== undefined) {
      warnWithFallback(
        logger,
        `DeepSeek Harness MCP: not importing ${obstacle}. ` +
          (isOwned
            ? "Define it in .rulesync/mcp.jsonc, or the next generate will remove the row."
            : "The row stays as it is."),
      );
      continue;
    }
    const config = row.config;
    const name = getRowServerName(row);
    if (!isPlainObject(config) || name === undefined || PROTOTYPE_POLLUTION_KEYS.has(name)) {
      continue;
    }
    const server: Record<string, unknown> = {};
    if (config.transport === "streamable-http") {
      server.type = "http";
      if (typeof config.url === "string") server.url = config.url;
      const headers = copyStringRecord(config.headers);
      if (headers !== undefined) server.headers = headers;
    } else {
      server.type = "stdio";
      if (typeof config.command === "string") server.command = config.command;
      if (isStringArray(config.args)) server.args = config.args;
      const env = copyStringRecord(config.env);
      if (env !== undefined) server.env = env;
      if (typeof config.cwd === "string") server.cwd = config.cwd;
    }
    if (row.disabled === true) server.disabled = true;

    mcpServers[name] = server;
    const dshServer: Record<string, unknown> = { ...server };
    let hasDshOnlyFields = copyPassthroughFields({
      source: isMcpServerRow(row) ? toClientConfig(config) : config,
      target: dshServer,
      serverName: name,
      logger,
    });
    // Imported under the namespaced key, never as canonical `oauth`.
    const oauth = resolveDshOauth({ oauth: config.oauth, config, serverName: name, logger });
    if (oauth !== undefined) {
      dshServer[DSH_OAUTH_CANONICAL_KEY] = oauth;
      hasDshOnlyFields = true;
    }
    if (hasDshOnlyFields) {
      dshOverrides[name] = dshServer;
    }
  }
  return { mcpServers, dshOverrides };
}

/**
 * DeepSeek Harness (`dsh`) MCP servers.
 *
 * dsh persists MCP servers as `insert` rows of the `@deepseek-ai/dsh-mcp-client`
 * plugin in a Cordis patch layer. Rulesync writes the home-level
 * `~/.dsh/cordis.patch.yml` (or `$DSH_HOME/cordis.patch.yml`; global only — dsh
 * has no project-scoped MCP file).
 * That file also carries the user's other patches, so rulesync owns only the
 * `@deepseek-ai/dsh-mcp-client` rows here: they are rewritten as a whole, every
 * other entry is preserved (the row of the hooks feature and `!!js` expressions
 * included), and the file is never deleted.
 *
 * With the `rowKind: "server"` option the servers are written as
 * `@deepseek-ai/dsh-mcp-manager/server` rows instead. Rulesync owns those whose
 * id is `rulesync-mcp-<name>`, whichever way the option is set, so changing it
 * replaces the rows of the other kind; other server rows are the user's.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/mcp-memory.md
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md
 */
export class DshMcp extends ToolMcp {
  /** Reports rows that import skips; set by `fromFile`. */
  private importLogger?: Logger;

  override isDeletable(): boolean {
    return false;
  }

  /**
   * The patch layer is the user's own, so a file that is not there yet is not
   * created to hold an empty list, whichever spelling `DSH_HOME` gives it.
   */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolMcpSettablePaths {
    return {
      relativeDirPath: getDshRelativeDirPath({ global }),
      relativeFilePath: DSH_CORDIS_PATCH_FILE_NAME,
    };
  }

  /** The patch file under both spellings of the harness home. */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return getDshCordisPatchWritePaths();
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<DshMcp> {
    if (!global) {
      throw new Error(DSH_GLOBAL_ONLY_MESSAGE);
    }
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";

    const dshMcp = new DshMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
    dshMcp.importLogger = logger;
    return dshMcp;
  }

  static async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    global = false,
    logger,
    featureOptions,
  }: ToolMcpFromRulesyncMcpParams): Promise<DshMcp> {
    if (!global) {
      throw new Error(DSH_GLOBAL_ONLY_MESSAGE);
    }
    const rowKind = resolveRowKind(featureOptions);
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const existingEntries = parseCordisPatchList(existingContent);
    const hasMcpRows = collectInsertRows(existingEntries).some(isOwnedRow);

    const servers = Object.entries(rulesyncMcp.getMcpServers()).filter(
      ([name]) => !PROTOTYPE_POLLUTION_KEYS.has(name),
    );
    const converted = servers
      .map(([name, server]) =>
        convertServerToDshRow({
          name,
          server,
          rawServer: rulesyncMcp.getRawMcpServer(name),
          logger,
        }),
      )
      .filter((row) => row !== null);
    const { drafts: clientDrafts, entries } = resolveNameClashes({
      drafts: converted,
      entries: existingEntries,
      rowKind,
      logger,
    });
    const drafts =
      rowKind === "server" ? toServerRows({ drafts: clientDrafts, entries, logger }) : clientDrafts;
    const ids = assignRowIds({
      serverNames: servers.map(([name]) => name),
      serverRowNames: new Set(drafts.filter(isMcpServerRow).map(({ config }) => config.serverName)),
      entries,
    });
    const rows = drafts.map((draft) => ({
      id: ids.get(draft.config.serverName) ?? `mcp-${draft.config.serverName}`,
      ...draft,
    }));
    warnServerRowsNeedManager({ rows, entries, logger });

    return new DshMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      // Nothing to add or remove: leave an existing file byte-for-byte alone
      // rather than normalizing the user's formatting and comments.
      fileContent:
        !hasMcpRows && rows.length === 0 && existingContent !== ""
          ? existingContent
          : stringifyCordisPatchList(replaceOwnedRows(entries, rows, logger)),
      validate,
      global,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const { mcpServers, dshOverrides } = convertRowsFromDsh(
      parseCordisPatchList(this.fileContent),
      this.importLogger,
    );
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify(
        {
          mcpServers,
          ...(Object.keys(dshOverrides).length > 0 && { dsh: { mcpServers: dshOverrides } }),
        },
        null,
        2,
      ),
    });
  }

  validate(): ValidationResult {
    try {
      parseCordisPatchList(this.fileContent);
      return { success: true, error: null };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): DshMcp {
    return new DshMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
