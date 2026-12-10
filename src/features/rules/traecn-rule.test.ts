import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { TraeRule } from "./trae-rule.js";
import { TraecnRule } from "./traecn-rule.js";

describe("TraecnRule", () => {
  it("should keep Trae's project rules directory and move user rules to ~/.trae-cn/user_rules/", () => {
    expect(TraecnRule.getSettablePaths()).toEqual(TraeRule.getSettablePaths());
    expect(TraecnRule.getSettablePaths({ global: true }).nonRoot.relativeDirPath).toBe(
      join(".trae-cn", "user_rules"),
    );
    expect(TraeRule.getSettablePaths({ global: true }).nonRoot.relativeDirPath).toBe(
      join(".trae", "user_rules"),
    );
  });
});
