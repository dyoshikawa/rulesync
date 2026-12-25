import { toJsonSchema as convert } from "@valibot/to-json-schema";

import type * as v from "../src/utils/valibot.js";

type JsonSchema = Record<string, unknown>;

/** Convert one schema node; `undefined` keeps Valibot's own conversion. */
function overrideNode({
  node,
  jsonSchema,
  closeObjects,
}: {
  node: { type: string };
  jsonSchema: JsonSchema;
  closeObjects: boolean;
}): JsonSchema {
  const { required, ...rest } = jsonSchema;
  return {
    ...rest,
    ...(node.type === "literal" && typeof rest.const === "string" && { type: "string" }),
    ...(node.type === "object" && closeObjects && { additionalProperties: false }),
    ...(Array.isArray(required) && required.length > 0 && { required }),
  };
}

/**
 * Move the object and `anyOf` schemas that occur more than once into
 * `definitions`. Written out in place they multiply the size of the schemas of
 * our source files, which editors download, by up to fifty.
 */
function shareRepeatedSchemas(root: JsonSchema): JsonSchema {
  const counts = new Map<string, number>();
  const isShareable = (value: unknown): value is JsonSchema =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    ("properties" in value || "anyOf" in value || "enum" in value) &&
    ("type" in value || "anyOf" in value);

  const count = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    if (isShareable(value)) {
      const key = JSON.stringify(value);
      const seen = counts.get(key) ?? 0;
      counts.set(key, seen + 1);
      // Its parts are counted once: they occur in the shared copy only.
      if (seen > 0) return;
    }
    for (const child of Object.values(value)) count(child);
  };
  count(root);

  const names = new Map<string, string>();
  const definitions: JsonSchema = {};
  const replace = (value: unknown, isRoot = false): unknown => {
    if (Array.isArray(value)) return value.map((item) => replace(item));
    if (typeof value !== "object" || value === null) return value;
    const replaceChildren = (): JsonSchema =>
      Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child)]));
    if (isRoot || !isShareable(value)) return replaceChildren();
    const key = JSON.stringify(value);
    if ((counts.get(key) ?? 0) < 2) return replaceChildren();
    let name = names.get(key);
    if (name === undefined) {
      name = `schema${names.size}`;
      names.set(key, name);
      definitions[name] = replaceChildren();
    }
    return { $ref: `#/definitions/${name}` };
  };

  const shared = replace(root, true) as JsonSchema;
  return names.size === 0 ? shared : { ...shared, definitions };
}

/**
 * Convert a schema to the JSON Schema (draft-07) of the input it accepts.
 * Checks written as code have no counterpart there and are left out.
 *
 * `closeObjects` makes an object that ignores unknown keys refuse them, so that
 * an editor marks a misspelled one.
 */
export function toJsonSchema(
  schema: v.GenericSchema,
  { closeObjects = false, shareRepeated = false } = {},
): JsonSchema {
  const converted = convert(schema, {
    target: "draft-07",
    typeMode: "input",
    errorMode: "ignore",
    overrideSchema: ({ valibotSchema, jsonSchema }) =>
      overrideNode({ node: valibotSchema, jsonSchema: { ...jsonSchema }, closeObjects }),
  }) as JsonSchema;
  return shareRepeated ? shareRepeatedSchemas(converted) : converted;
}
