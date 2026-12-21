import { describe, expect, it } from "vite-plus/test";

import {
  describeOpencodeRule,
  findOverriddenOpencodeRestrictions,
  type OpencodeRule,
} from "./opencode-overridden-rules.js";

describe("findOverriddenOpencodeRestrictions", () => {
  const rules = (...entries: Array<[string, string, OpencodeRule["action"]]>): OpencodeRule[] =>
    entries.map(([key, pattern, action]) => ({ key, pattern, action }));
  const overridden = (list: OpencodeRule[]) =>
    findOverriddenOpencodeRestrictions(list).map(
      ({ rule, overriddenBy }) =>
        `${describeOpencodeRule(rule)} < ${describeOpencodeRule(overriddenBy)}`,
    );

  it("reports a deny or ask a later, looser rule of the same key covers", () => {
    expect(overridden(rules(["bash", "rm *", "deny"], ["bash", "*", "allow"]))).toEqual([
      '"bash": "rm *" deny < "bash": "*" allow',
    ]);
    expect(overridden(rules(["bash", "rm -rf *", "deny"], ["bash", "rm *", "ask"]))).toEqual([
      '"bash": "rm -rf *" deny < "bash": "rm *" ask',
    ]);
  });

  it("reports a rule a later key covering its key overrides", () => {
    expect(overridden(rules(["bash", "rm *", "deny"], ["*", "*", "allow"]))).toEqual([
      '"bash": "rm *" deny < "*": "*" allow',
    ]);
    expect(
      overridden(rules(["github_delete", "*", "deny"], ["github_*", "*", "allow"])),
    ).toHaveLength(1);
  });

  it("does not report an exception carved out after a broader rule", () => {
    expect(overridden(rules(["bash", "*", "deny"], ["bash", "git *", "allow"]))).toEqual([]);
    expect(overridden(rules(["bash", "rm *", "deny"], ["bash", "rm -i *", "allow"]))).toEqual([]);
    // A narrower key is an exception too.
    expect(overridden(rules(["*", "*", "deny"], ["read", "*", "allow"]))).toEqual([]);
  });

  it("does not report the safe order or an equally strict later rule", () => {
    expect(overridden(rules(["bash", "*", "allow"], ["bash", "rm *", "deny"]))).toEqual([]);
    expect(overridden(rules(["bash", "rm *", "deny"], ["bash", "*", "deny"]))).toEqual([]);
  });

  it("does not claim a `?` covers a run another pattern's `*` matches", () => {
    expect(overridden(rules(["bash", "r*", "deny"], ["bash", "r?", "allow"]))).toEqual([]);
    expect(overridden(rules(["bash", "rm", "deny"], ["bash", "r?", "allow"]))).toHaveLength(1);
  });

  it("matches case-sensitively, as OpenCode does on Linux", () => {
    expect(overridden(rules(["bash", "rm *", "deny"], ["bash", "RM *", "allow"]))).toEqual([]);
  });
});
