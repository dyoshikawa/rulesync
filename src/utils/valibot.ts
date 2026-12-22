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
 * - `parse` and `safeParse` report what was expected and where, never the value
 *   itself. Valibot quotes the value, which can be a credential.
 */
import * as valibot from "valibot";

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
  string,
  transform,
  trim,
  tuple,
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

/** Write an issue path the way JavaScript would: `bash["git *"]`, `targets[0]`. */
export function formatIssuePath(path: SchemaIssue["path"]): string {
  return path
    .map((segment, index) => {
      if (typeof segment === "number") return `[${segment}]`;
      if (!/^[\w$-]+$/.test(segment)) return `[${JSON.stringify(segment)}]`;
      return index === 0 ? segment : `.${segment}`;
    })
    .join("");
}

/** The input did not match a schema. The message lists every issue. */
export class SchemaError extends Error {
  readonly issues: SchemaIssue[];

  constructor(issues: SchemaIssue[]) {
    super(formatSchemaIssues(issues));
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

const describeMissing = (expected: string): string =>
  `is required, expected ${describeExpected(expected)}`;

/** The message of an issue whose schema carries none of its own. */
function describeIssue(issue: valibot.BaseIssue<unknown>): string {
  if (issue.type === "strict_object" && issue.expected === "never") return "is not a known key";
  const expected = issue.expected ?? "another value";
  // A literal or an option of the right type is wrong by its value, and a pipe
  // action measures the value: neither may quote it.
  if (issue.input === undefined) return describeMissing(expected);
  if (issue.kind !== "schema" || issue.type === "picklist" || issue.type === "literal") {
    return `expected ${withoutParentheses(expected)}`;
  }
  return `expected ${describeExpected(expected)}, received ${describeType(issue.input)}`;
}

function toSchemaIssue({ path, message }: valibot.BaseIssue<unknown>): SchemaIssue {
  return {
    path: (path ?? []).map(({ key }) => (typeof key === "number" ? key : String(key))),
    message,
  };
}

/** Write issues as one sentence, e.g. `targets[0]: expected "*"; name: is required`. */
function formatSchemaIssues(issues: readonly SchemaIssue[]): string {
  return issues
    .map(({ path, message }) =>
      path.length === 0 ? message : `${formatIssuePath(path)}: ${message}`,
    )
    .join("; ");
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
    check: checkObject,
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
      dataset.value = Object.fromEntries([
        ...Object.entries(dataset.value),
        ...Object.entries(dropped.value as Record<string, unknown>),
      ]);
      const [first, ...more] = [...(dataset.issues ?? []), ...(dropped.issues ?? [])];
      return first === undefined
        ? dataset
        : { typed: false, value: dataset.value, issues: [first, ...more] };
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
      }
      const checked = Object.fromEntries(output);
      const [first, ...rest] = issues;
      return first === undefined
        ? { typed: true, value: checked, issues: undefined }
        : { typed: false, value: checked, issues: [first, ...rest] };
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
      for (const option of self.options) {
        const dataset = option["~run"]({ value }, config);
        if (dataset.issues === undefined) return dataset;
        if (dataset.typed || dataset.issues.some(({ path }) => path !== undefined)) {
          nearMisses.push(dataset.issues);
        }
      }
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
