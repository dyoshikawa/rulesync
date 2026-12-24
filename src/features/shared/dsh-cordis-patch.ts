import { isDeepStrictEqual } from "node:util";

import { CORE_SCHEMA, defineScalarTag, DUMP_SCHEMA, dump } from "js-yaml";

import { DSH_HOOKS_ROW_ID, DSH_HOOKS_ROW_NAME } from "../../constants/dsh-paths.js";
import { formatError } from "../../utils/error.js";
import { addTrailingNewline } from "../../utils/file.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";

/**
 * The DeepSeek Harness home patch layer (`$DSH_HOME/cordis.patch.yml`), which
 * the mcp and hooks features both write. Its root is a YAML list of the user's
 * own patch entries, not a mapping, so it does not go through the shared-config
 * gateway; each feature owns the plugin rows named in `SHARED_LIST_OWNERSHIP`
 * and leaves every other entry and row as it is.
 */

/**
 * An unevaluated Cordis `!!js` expression (`cwd: !!js process.cwd()`). Kept as
 * an opaque value so the patch entries rulesync does not own are written back
 * with the tag intact; js-yaml's default schema rejects the tag outright.
 */
export class DshJsExpression {
  constructor(readonly source: string) {}
}

const DSH_JS_TAG = defineScalarTag<DshJsExpression>("tag:yaml.org,2002:js", {
  resolve: (source) => new DshJsExpression(source),
  identify: (data) => data instanceof DshJsExpression,
  represent: (data: DshJsExpression) => data.source,
});

const DSH_LOAD_SCHEMA = CORE_SCHEMA.withTags(DSH_JS_TAG);
const DSH_DUMP_SCHEMA = DUMP_SCHEMA.withTags(DSH_JS_TAG);

/**
 * Parse the Cordis patch list. The root is a YAML sequence of patch entries;
 * an empty (or comment-only) file is an empty list. Any other root is refused
 * rather than overwritten, since the file carries the user's own patches.
 */
export function parseCordisPatchList(fileContent: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = loadYaml(fileContent, { schema: DSH_LOAD_SCHEMA });
  } catch (error) {
    throw new Error(`Failed to parse DeepSeek Harness cordis.patch.yml: ${formatError(error)}`, {
      cause: error,
    });
  }
  if (parsed === undefined || parsed === null) {
    return [];
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      "DeepSeek Harness cordis.patch.yml must be a YAML list of patch entries; refusing to overwrite it",
    );
  }
  return parsed;
}

export function stringifyCordisPatchList(entries: unknown[]): string {
  return dump(entries, { schema: DSH_DUMP_SCHEMA, noRefs: true, lineWidth: -1 });
}

/** Every row of every `insert` entry in the file. */
export function collectInsertRows(entries: unknown[]): Record<string, unknown>[] {
  return entries.flatMap((entry) =>
    isPlainObject(entry) && Array.isArray(entry.insert) ? entry.insert.filter(isPlainObject) : [],
  );
}

export function hasOnlyInsertKey(entry: Record<string, unknown>): boolean {
  return Object.keys(entry).every((key) => key === "insert");
}

/**
 * Whether a row mounts the generated hooks plugin. The file it names is one only
 * rulesync writes, so the name is what makes the row rulesync's; the `id` alone
 * would claim a row the user gave the same id.
 */
function isHooksPluginRow(row: unknown): boolean {
  return isPlainObject(row) && row.name === DSH_HOOKS_ROW_NAME;
}

/**
 * The `id` of the hooks row: the one it already has, since other patch layers
 * target a row by its id, otherwise `rulesync-hooks`, suffixed when something
 * else in the file uses that id.
 */
function hooksRowId(entries: unknown[]): string {
  const rows = collectInsertRows(entries);
  const usedByOthers = new Set(rows.filter((row) => !isHooksPluginRow(row)).map((row) => row.id));
  const existing = rows.find(isHooksPluginRow)?.id;
  if (typeof existing === "string" && existing !== "" && !usedByOthers.has(existing)) {
    return existing;
  }
  let id = DSH_HOOKS_ROW_ID;
  for (let suffix = 2; usedByOthers.has(id); suffix++) id = `${DSH_HOOKS_ROW_ID}-${suffix}`;
  return id;
}

/**
 * `entries` with exactly one hooks row (`replacement`), or none when it is
 * `undefined`. An existing row is rewritten where it stands, further copies are
 * removed, and an entry left with an empty `insert` loses that key, or is
 * dropped when it held nothing else. A new row gets an entry of its own at the
 * end of the file.
 */
function replaceHooksRow({
  entries,
  replacement,
}: {
  entries: unknown[];
  replacement: { id: string; name: string } | undefined;
}): unknown[] {
  let pending = replacement;
  const result: unknown[] = [];
  for (const entry of entries) {
    if (
      !isPlainObject(entry) ||
      !Array.isArray(entry.insert) ||
      !entry.insert.some(isHooksPluginRow)
    ) {
      result.push(entry);
      continue;
    }
    const insert: unknown[] = [];
    for (const row of entry.insert) {
      if (!isHooksPluginRow(row)) {
        insert.push(row);
      } else if (pending !== undefined) {
        insert.push(pending);
        pending = undefined;
      }
    }
    if (insert.length > 0) {
      result.push({ ...entry, insert });
    } else if (!hasOnlyInsertKey(entry)) {
      const { insert: _removed, ...rest } = entry;
      result.push(rest);
    }
  }
  if (pending !== undefined) result.push({ insert: [pending] });
  return result;
}

/** `content` when it parses to exactly `entries`, so a text edit is only used when it is right. */
function ifParsesTo(content: string, entries: unknown[]): string | undefined {
  try {
    return isDeepStrictEqual(parseCordisPatchList(content), entries) ? content : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the patch file mounts the generated hooks plugin. */
export function hasDshHooksRow(fileContent: string): boolean {
  return collectInsertRows(parseCordisPatchList(fileContent)).some(isHooksPluginRow);
}

/**
 * The patch file with the row that mounts the generated hooks plugin, or
 * without it when `mounted` is false. A file that already is that way comes back
 * byte for byte. Where appending or cutting out the row's own lines gives the
 * right list, the rest of the file keeps its comments and formatting; otherwise
 * the whole list is serialized again.
 */
export function withDshHooksRow({
  fileContent,
  mounted,
}: {
  fileContent: string;
  mounted: boolean;
}): string {
  const entries = parseCordisPatchList(fileContent);
  const row = { id: hooksRowId(entries), name: DSH_HOOKS_ROW_NAME };
  const updated = replaceHooksRow({ entries, replacement: mounted ? row : undefined });
  if (isDeepStrictEqual(updated, entries)) return fileContent;

  const rowText = stringifyCordisPatchList([{ insert: [row] }]);
  // A block list cannot follow the `[]` of an empty one.
  const base = fileContent === "" ? "" : addTrailingNewline(fileContent).replace(/^\[\]\n$/m, "");
  let edited = mounted ? base + rowText : base.replace(rowText, () => "");
  // dsh refuses to start on a patch file that holds no list at all, so the
  // empty one is spelled out below whatever comments are left.
  if (updated.length === 0) edited += stringifyCordisPatchList([]);
  return ifParsesTo(edited, updated) ?? stringifyCordisPatchList(updated);
}
