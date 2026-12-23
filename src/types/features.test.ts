import { describe, expect, it } from "vite-plus/test";

import { toJsonSchema } from "../../scripts/json-schema.js";
import * as v from "../utils/valibot.js";
import { RulesyncFeaturesSchema } from "./features.js";

describe("RulesyncFeaturesSchema", () => {
  it("should continue accepting the deprecated ignore feature", () => {
    expect(v.safeParse(RulesyncFeaturesSchema, ["ignore"]).success).toBe(true);
  });

  it("should expose ignore deprecation metadata in JSON Schema", () => {
    const schema = toJsonSchema(RulesyncFeaturesSchema);
    const items = schema.items as {
      anyOf?: Array<Record<string, unknown>>;
    };
    const ignoreSchema = items.anyOf?.find((item) => item.const === "ignore");

    expect(ignoreSchema).toMatchObject({
      const: "ignore",
      deprecated: true,
      description: expect.stringContaining("use the permissions feature"),
    });
  });
});
