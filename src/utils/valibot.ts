/**
 * Valibot as rulesync uses it. Import it from here, never from "valibot":
 *
 * ```ts
 * import * as v from "../../utils/valibot.js";
 * ```
 *
 * Everything comes from Valibot except the names defined below, which replace
 * the ones it exports. They decide some inputs differently, because these
 * schemas read files that a tool or a person wrote:
 *
 * - An object schema refuses an array, and a record any object that is not a
 *   plain one. Valibot reads `["a"]` as `{ "0": "a" }`.
 * - `constructor` and `prototype` are ordinary keys, e.g. of a server someone
 *   named that way. Valibot drops them without a word. `__proto__` is dropped.
 * - A number is finite.
 * - A tuple has no further items. Valibot's `tuple` drops them without a word.
 * - `parse` and `safeParse` report what was expected and where, never the value
 *   itself. Valibot quotes the value, which can be a credential.
 */
import * as valibot from "valibot";

import { stripControlCharacters } from "./control-characters.js";
import { truncateText } from "./truncate.js";
import { isPlainObject, isRecord } from "./type-guards.js";

// By name, not `export *`: the bundler of the published type definitions leaves
// a star export of another package out, and a name missing here is a reminder
// to check how Valibot treats the inputs above before using it.
export {
  array,
  boolean,
  check,
  gtValue,
  literal,
  maxLength,
  maxValue,
  metadata,
  minLength,
  minValue,
  null,
  nullable,
  optional,
  partial,
  picklist,
  pipe,
  regex,
  required,
  safeInteger,
  strictTuple as tuple,
  string,
  transform,
  trim,
  unknown,
} from "valibot";
export type { GenericSchema, InferInput, InferOutput } from "valibot";

/** One problem with the input: where it is, and what was expected there. */
export type SchemaIssue = {
  path: Array<string | number>;
  message: string;
};

export type SafeParseResult<TOutput> =
  | { success: true; data: TOutput; error?: undefined }
  | { success: false; data?: undefined; error: SchemaError };

/** A key longer than this is cut in a message: every issue below it repeats it. */
const MAX_PATH_KEY_LENGTH = 200;

/** Write an issue path the way JavaScript would: `bash["git *"]`, `targets[0]`. */
export function formatIssuePath(path: SchemaIssue["path"]): string {
  return path
    .map((key, index) => {
      if (typeof key === "number") return `[${key}]`;
      const segment = truncateText({ text: key, maxLength: MAX_PATH_KEY_LENGTH, suffix: "…" });
      if (!/^[\w$-]+$/.test(segment)) return `[${JSON.stringify(segment)}]`;
      return index === 0 ? segment : `.${segment}`;
    })
    .join("");
}

/**
 * The input did not match a schema. The message lists the first issues, without
 * the control characters a key of the input can bring along.
 */
export class SchemaError extends Error {
  readonly issues: SchemaIssue[];

  constructor(issues: SchemaIssue[]) {
    super(stripControlCharacters(formatSchemaIssues(issues)));
    this.name = "SchemaError";
    this.issues = issues;
  }
}

/** Name the type of a value, without the value. */
function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  return typeof value;
}

/** Valibot puts a list of alternatives in parentheses. */
const withoutParentheses = (expected: string): string => expected.replace(/^\((.*)\)$/s, "$1");

/** Valibot calls the types `Object` and `Array`. */
const describeExpected = (expected: string): string =>
  withoutParentheses(expected).replaceAll(/\b(?:Object|Array)\b/g, (name) => name.toLowerCase());

/** `required` expects `!undefined`, which says no more than "is required". */
const describeMissing = (expected: string): string =>
  expected === "!undefined" ? "is required" : `is required, expected ${describeExpected(expected)}`;

/** "at least 1 item" for a list, "at least 1 character" for a string. */
function describeLength({ limit, count, input }: { limit: string; count: number; input: unknown }) {
  const unit = typeof input === "string" ? "character" : "item";
  return `expected ${limit} ${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** The message of an issue whose schema carries none of its own. */
function describeIssue(issue: valibot.BaseIssue<unknown>): string {
  const { input, requirement } = issue;
  switch (issue.type) {
    case "strict_object":
      if (issue.expected === "never") return "is not a known key";
      break;
    case "strict_tuple":
      if (issue.expected === "never") return "is one item too many";
      break;
    case "safe_integer":
      return Number.isInteger(input)
        ? `expected an integer up to ${Number.MAX_SAFE_INTEGER}`
        : "expected an integer";
    case "min_length":
      return describeLength({ limit: "at least", count: Number(requirement), input });
    case "max_length":
      return describeLength({ limit: "at most", count: Number(requirement), input });
  }
  if (issue.expected === null) return "is not an accepted value";
  if (input === undefined) return describeMissing(issue.expected);
  // A literal or an option of the right type is wrong by its value, and a pipe
  // action measures the value: neither may quote it.
  if (issue.kind !== "schema" || issue.type === "picklist" || issue.type === "literal") {
    return `expected ${withoutParentheses(issue.expected)}`;
  }
  return `expected ${describeExpected(issue.expected)}, received ${describeType(input)}`;
}

function toSchemaIssue({ path, message }: valibot.BaseIssue<unknown>): SchemaIssue {
  return {
    path: (path ?? []).map(({ key }) => (typeof key === "number" ? key : String(key))),
    message,
  };
}

const MAX_LISTED_ISSUES = 20;

/** Write the first issues as one sentence: `targets[0]: expected "*"; and 3 more`. */
function formatSchemaIssues(issues: readonly SchemaIssue[]): string {
  const listed = issues
    .slice(0, MAX_LISTED_ISSUES)
    .map(({ path, message }) =>
      path.length === 0 ? message : `${formatIssuePath(path)}: ${message}`,
    );
  const unlisted = issues.length - listed.length;
  return [...listed, ...(unlisted > 0 ? [`and ${unlisted} more`] : [])].join("; ");
}

/** Check `input` against `schema`, without throwing. */
export function safeParse<const TSchema extends valibot.GenericSchema>(
  schema: TSchema,
  input: unknown,
): SafeParseResult<valibot.InferOutput<TSchema>> {
  const result = valibot.safeParse(schema, input, { message: describeIssue });
  return result.success
    ? { success: true, data: result.output }
    : { success: false, error: new SchemaError(result.issues.map(toSchemaIssue)) };
}

/** Check `input` against `schema`; throws a {@link SchemaError}. */
export function parse<const TSchema extends valibot.GenericSchema>(
  schema: TSchema,
  input: unknown,
): valibot.InferOutput<TSchema> {
  const result = safeParse(schema, input);
  if (!result.success) throw result.error;
  return result.data;
}

type Run = valibot.GenericSchema["~run"];
type Config = Parameters<Run>[1];
type Dataset = ReturnType<Run>;
type Issue = { -readonly [K in keyof valibot.BaseIssue<unknown>]: valibot.BaseIssue<unknown>[K] };

/** The issue of a value that is not of the type `schema` describes. */
function refuse({ schema, value }: { schema: valibot.GenericSchema; value: unknown }): Issue {
  const issue: Issue = {
    kind: "schema",
    type: schema.type,
    input: value,
    expected: schema.expects,
    received: describeType(value),
    message: "",
  };
  return { ...issue, message: describeIssue(issue) };
}

/**
 * Make `schema` refuse the values `accepts` refuses, and pass the rest through
 * `check` (its own check by default).
 */
function withInput<TSchema extends valibot.GenericSchema>({
  schema,
  accepts,
  check = ({ run, value, config }) => run({ value }, config),
}: {
  schema: TSchema;
  accepts: (value: unknown) => boolean;
  check?: (params: { self: TSchema; run: Run; value: unknown; config: Config }) => Dataset;
}): TSchema {
  const run: Run = schema["~run"];
  return Object.assign(schema, {
    // `this`, not `schema`: `partial` and `required` copy the properties of a
    // schema into a new one that has other entries.
    "~run"(this: TSchema, dataset: Parameters<Run>[0], config: Config): Dataset {
      if (accepts(dataset.value)) {
        return check({ self: this, run: run.bind(this), value: dataset.value, config });
      }
      const issue = refuse({ schema: this, value: dataset.value });
      return { typed: false, value: dataset.value, issues: [issue] };
    },
  });
}

/**
 * The check of an object schema. Valibot names the missing key as what it
 * expected; say what the key should hold instead.
 */
const checkObject = ({
  self,
  run,
  value,
  config,
}: {
  self: valibot.GenericSchema & { entries: valibot.ObjectEntries };
  run: Run;
  value: unknown;
  config: Config;
}): Dataset => {
  const dataset = run({ value }, config);
  for (const issue of (dataset.issues ?? []) as Issue[]) {
    const [item, ...deeper] = issue.path ?? [];
    if (item?.origin !== "key" || deeper.length > 0 || issue.type !== self.type) continue;
    // An unknown key of a strict object is reported the same way.
    const key = String(item.key);
    const entry = Object.hasOwn(self.entries, key) ? self.entries[key] : undefined;
    if (entry !== undefined) issue.message = describeMissing(entry.expects);
  }
  return dataset;
};

const isNotArray = (value: unknown): boolean => !Array.isArray(value);

/** Keys that Valibot leaves out of what it returns, although they are harmless. */
const KEYS_DROPPED_BY_VALIBOT = ["constructor", "prototype"];

const hasDroppedKey = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && KEYS_DROPPED_BY_VALIBOT.some((key) => Object.hasOwn(value, key));

/** An object with the given entries. Other keys are left out of the output. */
export function object<const TEntries extends valibot.ObjectEntries>(
  entries: TEntries,
): valibot.ObjectSchema<TEntries, undefined> {
  return withInput({ schema: valibot.object(entries), accepts: isNotArray, check: checkObject });
}

/** An object with the given entries and no other key. */
export function strictObject<const TEntries extends valibot.ObjectEntries>(
  entries: TEntries,
): valibot.StrictObjectSchema<TEntries, undefined> {
  return withInput({
    schema: valibot.strictObject(entries),
    accepts: isNotArray,
    check: ({ self, run, value, config }) => {
      const dataset = checkObject({ self, run, value, config });
      // Valibot stops at the first unknown key.
      const reported = dataset.issues?.find(
        ({ type, expected, path }) =>
          type === self.type && expected === "never" && path?.length === 1,
      );
      if (reported === undefined || !isRecord(value)) return dataset;
      const [, ...others] = Object.keys(value).filter((key) => !Object.hasOwn(entries, key));
      for (const key of others) {
        const item: valibot.ObjectPathItem = {
          type: "object",
          origin: "key",
          input: value,
          key,
          value: value[key],
        };
        dataset.issues?.push({ ...reported, input: key, path: [item] });
      }
      return dataset;
    },
  });
}

/** An object with the given entries. Other keys are kept, unchecked. */
export function looseObject<const TEntries extends valibot.ObjectEntries>(
  entries: TEntries,
): valibot.LooseObjectSchema<TEntries, undefined> {
  return withInput({
    schema: valibot.looseObject(entries),
    accepts: isNotArray,
    check: ({ self, run, value, config }) => {
      const dataset = checkObject({ self, run, value, config });
      if (!hasDroppedKey(value) || !isRecord(dataset.value)) return dataset;
      const checked = dataset.value;
      const unchecked = Object.keys(value).filter(
        (key) => !Object.hasOwn(self.entries, key) && key !== "__proto__",
      );
      dataset.value = Object.fromEntries([
        ...Object.entries(checked).filter(([key]) => Object.hasOwn(self.entries, key)),
        ...unchecked.map((key) => [key, value[key]]),
      ]);
      return dataset;
    },
  });
}

/** An object with the given entries, whose other values each match `rest`. */
export function objectWithRest<
  const TEntries extends valibot.ObjectEntries,
  const TRest extends valibot.GenericSchema,
>(entries: TEntries, rest: TRest): valibot.ObjectWithRestSchema<TEntries, TRest, undefined> {
  const others = record(valibot.string(), rest);
  return withInput({
    schema: valibot.objectWithRest(entries, rest),
    accepts: isNotArray,
    check: ({ self, run, value, config }) => {
      const dataset = checkObject({ self, run, value, config });
      if (!hasDroppedKey(value) || !isRecord(dataset.value)) return dataset;
      const dropped = others["~run"](
        {
          value: Object.fromEntries(
            KEYS_DROPPED_BY_VALIBOT.filter((key) => Object.hasOwn(value, key)).map((key) => [
              key,
              value[key],
            ]),
          ),
        },
        config,
      );
      const checked = { ...dataset.value, ...(dropped.value as Record<string, unknown>) };
      const known = Object.keys(checked).filter((key) => Object.hasOwn(self.entries, key));
      const unknown = Object.keys(value).filter(
        (key) => !Object.hasOwn(self.entries, key) && Object.hasOwn(checked, key),
      );
      dataset.value = Object.fromEntries([...known, ...unknown].map((key) => [key, checked[key]]));
      const [first, ...more] = [...(dataset.issues ?? []), ...(dropped.issues ?? [])];
      return first === undefined
        ? dataset
        : ({
            typed: dataset.typed && dropped.typed,
            value: dataset.value,
            issues: [first, ...more],
          } as Dataset);
    },
  });
}

/** An object whose keys and values each match a schema. */
export function record<
  const TKey extends valibot.GenericSchema<string, string>,
  const TValue extends valibot.GenericSchema,
>(key: TKey, value: TValue): valibot.RecordSchema<TKey, TValue, undefined> {
  return withInput({
    schema: valibot.record(key, value),
    accepts: isPlainObject,
    // Entry by entry rather than through Valibot's own check, which would skip
    // the ones named in KEYS_DROPPED_BY_VALIBOT without looking at their value.
    check: ({ self, value: input, config }) => {
      const issues: valibot.BaseIssue<unknown>[] = [];
      const output: [string, unknown][] = [];
      // As in Valibot: a value of the right type that only fails a check of its
      // own does not keep the checks around the record from running.
      let typed = true;
      for (const [name, item] of Object.entries(input as Record<string, unknown>)) {
        if (name === "__proto__") continue;
        const keyDataset = self.key["~run"]({ value: name }, config);
        const valueDataset = self.value["~run"]({ value: item }, config);
        const pathItem: valibot.ObjectPathItem = {
          type: "object",
          origin: "value",
          input: input as Record<string, unknown>,
          key: name,
          value: item,
        };
        for (const issue of [...(keyDataset.issues ?? []), ...(valueDataset.issues ?? [])]) {
          issues.push({ ...issue, path: [pathItem, ...(issue.path ?? [])] });
        }
        output.push([name, valueDataset.value]);
        typed = typed && keyDataset.typed && valueDataset.typed;
      }
      const checked = Object.fromEntries(output);
      const [first, ...rest] = issues;
      return first === undefined
        ? { typed: true, value: checked, issues: undefined }
        : ({ typed, value: checked, issues: [first, ...rest] } as Dataset);
    },
  });
}

/**
 * A value that matches one of the options; the first that does decides the
 * output. When none does, the options that were at least of the right type say
 * what was wrong: a list with a bad item is not told that it is no string.
 */
export function union<
  const TOptions extends valibot.UnionOptions,
  const TMessage extends string | undefined = undefined,
>(options: TOptions, message?: TMessage): valibot.UnionSchema<TOptions, TMessage> {
  return withInput({
    schema: valibot.union(options, message as TMessage),
    accepts: () => true,
    check: ({ self, value, config }) => {
      const nearMisses: (readonly valibot.BaseIssue<unknown>[])[] = [];
      const typed: Dataset[] = [];
      for (const option of self.options) {
        const dataset = option["~run"]({ value }, config);
        if (dataset.issues === undefined) return dataset;
        if (dataset.typed) typed.push(dataset);
        if (dataset.typed || dataset.issues.some(({ path }) => path !== undefined)) {
          nearMisses.push(dataset.issues);
        }
      }
      // Of the right type down to its items, so its own checks say it best, also
      // where the union has a message.
      if (typed.length === 1 && typed[0] !== undefined) return typed[0];
      const [first, ...others] = nearMisses;
      if (message === undefined && first?.[0] !== undefined && others.length === 0) {
        return { typed: false, value, issues: [first[0], ...first.slice(1)] };
      }
      const refused = refuse({ schema: self, value });
      if (message !== undefined) refused.message = message;
      else if (first !== undefined) {
        const forms = nearMisses.map((issues) => formatSchemaIssues(issues.map(toSchemaIssue)));
        refused.message = `matches none of the accepted forms (${forms.join(" / ")})`;
      }
      return { typed: false, value, issues: [refused] };
    },
  });
}

/** A finite number. */
export function number(): valibot.NumberSchema<undefined> {
  return withInput({ schema: valibot.number(), accepts: Number.isFinite });
}
