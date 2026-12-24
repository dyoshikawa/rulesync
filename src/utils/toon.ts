/**
 * One row of a TOON list: plain strings, or non-empty lists of strings. Field
 * names are literals in rulesync's own code and are written as they are, so
 * they must be plain identifiers.
 */
type ToonRecord = Record<string, string | string[]>;

/** Text a TOON reader would otherwise take for a boolean, null, or number. */
const TYPED_LITERAL_PATTERN = /^(?:true|false|null|[+-]?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$/;

/** An edge space, a leading list or comment marker, or structural syntax. */
const STRUCTURAL_PATTERN = /^[ #-]| $|[:,[\]{}]/;

const SHORT_ESCAPES = new Map([
  ["\\", "\\\\"],
  ['"', '\\"'],
  ["\n", "\\n"],
  ["\r", "\\r"],
  ["\t", "\\t"],
]);

function escapeText(text: string): string {
  // DEL, the C1 range and the line and paragraph separators may stay literal in
  // TOON, but some readers end a line at NEL, U+2028 or U+2029 and would see
  // rows that are not there.
  return text.replace(
    /[\\"\p{Cc}\u2028\u2029]/gu,
    (char) => SHORT_ESCAPES.get(char) ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function encodeText(text: string): string {
  // A lone surrogate has no UTF-8 form: writing it would silently put U+FFFD
  // into the generated file.
  const loneSurrogateIndex = text.search(/\p{Surrogate}/u);
  if (loneSurrogateIndex !== -1) {
    const code = text.charCodeAt(loneSurrogateIndex).toString(16).toUpperCase();
    throw new TypeError(
      `Cannot encode string value containing an unpaired surrogate U+${code} at index ${loneSurrogateIndex}`,
    );
  }

  const escaped = escapeText(text);
  const needsQuotes =
    text === "" ||
    escaped !== text ||
    STRUCTURAL_PATTERN.test(text) ||
    TYPED_LITERAL_PATTERN.test(text);
  return needsQuotes ? `"${escaped}"` : text;
}

/**
 * The records as rows of one table, in the first record's field order, when all
 * of them have the same fields and no field holds a list. Null otherwise.
 */
function toTable(records: ToonRecord[]): { fields: string[]; rows: string[][] } | null {
  const fields = Object.keys(records[0] ?? {});
  const rows: string[][] = [];
  for (const record of records) {
    const cells = fields.map((field) => record[field]).filter((cell) => typeof cell === "string");
    if (cells.length !== fields.length || Object.keys(record).length !== fields.length) {
      return null;
    }
    rows.push(cells);
  }
  return { fields, rows };
}

function encodeField(name: string, value: string | string[]): string {
  return typeof value === "string"
    ? `${name}: ${encodeText(value)}`
    : `${name}[${value.length}]: ${value.map(encodeText).join(",")}`;
}

/**
 * Encode `{ [name]: records }` as TOON (https://github.com/toon-format/spec,
 * version 4.4), without a trailing newline. Covers the part of the format
 * rulesync writes: one named, non-empty list of flat records, as a table when
 * the records are uniform and as a list of `- ` items when they are not.
 */
export function encodeToonRecords({
  name,
  records,
}: {
  name: string;
  records: ToonRecord[];
}): string {
  const table = toTable(records);
  if (table !== null) {
    const rows = table.rows.map((cells) => `  ${cells.map(encodeText).join(",")}`);
    return [`${name}[${records.length}]{${table.fields.join(",")}}:`, ...rows].join("\n");
  }

  const items = records.map(
    (record) =>
      `  - ${Object.entries(record)
        .map(([field, value]) => encodeField(field, value))
        .join("\n    ")}`,
  );
  return [`${name}[${records.length}]:`, ...items].join("\n");
}
