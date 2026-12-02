import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { loadYaml } from "../../utils/yaml.js";
import { KiroCheck } from "./kiro-check.js";
import { RulesyncCheck } from "./rulesync-check.js";

const RULES_PATH = "REVIEW_RULES.yaml";

function createCheck({
  name,
  body = "Build SQL with parameters.",
  frontmatter = {},
}: {
  name: string;
  body?: string;
  frontmatter?: Record<string, unknown>;
}) {
  return new RulesyncCheck({
    relativeDirPath: ".rulesync/checks",
    relativeFilePath: `${name}.md`,
    frontmatter: { targets: ["*"], ...frontmatter },
    body,
  });
}

describe("KiroCheck", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  async function generate(rulesyncChecks: RulesyncCheck[], logger = createMockLogger()) {
    const files = await KiroCheck.fromRulesyncChecks({
      outputRoot: testDir,
      relativeDirPath: ".",
      rulesyncChecks,
      logger,
    });
    for (const file of files) {
      await writeFileContent(join(testDir, file.getRelativePathFromCwd()), file.getFileContent());
    }
    return files;
  }

  it("writes one custom rule per check with id, rule, blocking and file-patterns", async () => {
    const [file] = await generate([
      createCheck({ name: "no-sql-concat", frontmatter: { severity: "critical" } }),
      createCheck({ name: "style", body: "Prefer the logger.", frontmatter: { severity: "low" } }),
      createCheck({
        name: "handlers",
        body: "Validate request bodies.",
        frontmatter: {
          severity: "high",
          kiro: { id: "handler_input", blocking: false, filePatterns: ["src/handlers/**/*.ts"] },
        },
      }),
    ]);

    expect(file?.getRelativePathFromCwd()).toBe(RULES_PATH);
    expect(loadYaml(file?.getFileContent() ?? "")).toEqual({
      "custom-rules": [
        { id: "no-sql-concat", rule: "Build SQL with parameters.", blocking: true },
        { id: "style", rule: "Prefer the logger." },
        {
          id: "handler_input",
          rule: "Validate request bodies.",
          blocking: false,
          "file-patterns": ["src/handlers/**/*.ts"],
        },
      ],
    });
  });

  it("turns a file stem into an id Kiro accepts and keeps ids unique", async () => {
    const [file] = await generate([
      createCheck({ name: "no.console log" }),
      createCheck({ name: "no-console-log" }),
    ]);
    const parsed = loadYaml(file?.getFileContent() ?? "") as {
      "custom-rules": Array<{ id: string }>;
    };
    expect(parsed["custom-rules"].map((rule) => rule.id)).toEqual([
      "no-console-log",
      "no-console-log-2",
    ]);
  });

  it("rejects a kiro.id Kiro would not accept", async () => {
    await expect(
      generate([createCheck({ name: "bad", frontmatter: { kiro: { id: "has space" } } })]),
    ).rejects.toThrow(/Invalid `kiro` block/);
  });

  it("merges into an existing file and stays stable across repeated generates", async () => {
    const handWritten = [
      "default-rule:",
      "  confidence-threshold: 7",
      "custom-rules:",
      "  - id: changelog-entry",
      "    rule: User-visible changes need a CHANGELOG entry.",
      "  - id: no-sql-concat",
      "    rule: Old text.",
      "file-exclusions:",
      "  use-defaults: true",
      "  exclude: ['docs/gen/**']",
      "",
    ].join("\n");
    await writeFileContent(join(testDir, RULES_PATH), handWritten);

    const checks = [
      createCheck({ name: "no-sql-concat" }),
      createCheck({ name: "new-rule", body: "Something new." }),
    ];
    await generate(checks);
    const first = await readFileContent(join(testDir, RULES_PATH));
    await generate(checks);
    const second = await readFileContent(join(testDir, RULES_PATH));

    expect(second).toBe(first);
    expect(loadYaml(second)).toEqual({
      "default-rule": { "confidence-threshold": 7 },
      "custom-rules": [
        { id: "changelog-entry", rule: "User-visible changes need a CHANGELOG entry." },
        { id: "no-sql-concat", rule: "Build SQL with parameters." },
        { id: "new-rule", rule: "Something new." },
      ],
      "file-exclusions": { "use-defaults": true, exclude: ["docs/gen/**"] },
    });
  });

  it("writes nothing and warns when no check targets Kiro but the file holds rules", async () => {
    await writeFileContent(
      join(testDir, RULES_PATH),
      "custom-rules:\n  - id: keep\n    rule: Keep me.\n",
    );
    const logger = createMockLogger();
    expect(await generate([], logger)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("still holds custom rules"));
  });

  it("never deletes an existing file, and allows deletion when there is none", async () => {
    expect(await KiroCheck.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(true);
    await writeFileContent(join(testDir, RULES_PATH), "custom-rules: []\n");
    expect(await KiroCheck.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(false);
  });

  it("warns about a per-target kiro-cli / kiro-ide block, which nothing reads", async () => {
    const logger = createMockLogger();
    await generate(
      [createCheck({ name: "a", frontmatter: { "kiro-cli": { blocking: true } } })],
      logger,
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Ignoring the `kiro-cli`"));
  });

  it("skips a rule longer than Kiro accepts, naming the check", async () => {
    const logger = createMockLogger();
    const [file] = await generate(
      [createCheck({ name: "long", body: "x".repeat(4001) }), createCheck({ name: "short" })],
      logger,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/skipped .*long\.md.*at most 4000/),
    );
    expect(loadYaml(file?.getFileContent() ?? "")).toEqual({
      "custom-rules": [{ id: "short", rule: "Build SQL with parameters." }],
    });
  });

  it("writes nothing when every targeted check is skipped", async () => {
    const logger = createMockLogger();
    expect(await generate([createCheck({ name: "long", body: "x".repeat(4001) })], logger)).toEqual(
      [],
    );
  });

  it("rejects more than 20 kiro.filePatterns", async () => {
    await expect(
      generate([
        createCheck({
          name: "many",
          frontmatter: { kiro: { filePatterns: Array.from({ length: 21 }, (_, i) => `d${i}/**`) } },
        }),
      ]),
    ).rejects.toThrow(/Invalid `kiro` block/);
  });

  it("fails rather than writing more than 20 rules, counting the ones already in the file", async () => {
    await writeFileContent(
      join(testDir, RULES_PATH),
      `custom-rules:\n${Array.from({ length: 15 }, (_, i) => `  - id: hand-${i}\n    rule: Hand ${i}.\n`).join("")}`,
    );
    const before = await readFileContent(join(testDir, RULES_PATH));
    await expect(
      generate(Array.from({ length: 6 }, (_, i) => createCheck({ name: `gen-${i}` }))),
    ).rejects.toThrow(/21 custom rules .*at most 20/);
    expect(await readFileContent(join(testDir, RULES_PATH))).toBe(before);
  });

  it("keeps a suffixed id within Kiro's 64-character limit", async () => {
    const longName = "a".repeat(64);
    const [file] = await generate([
      createCheck({ name: longName }),
      createCheck({ name: "b", frontmatter: { kiro: { id: longName } } }),
    ]);
    const ids = (
      loadYaml(file?.getFileContent() ?? "") as { "custom-rules": Array<{ id: string }> }
    )["custom-rules"].map((rule) => rule.id);
    expect(ids).toEqual([longName, `${"a".repeat(62)}-2`]);
  });

  it("warns about duplicate ids already in the file", async () => {
    await writeFileContent(
      join(testDir, RULES_PATH),
      "custom-rules:\n  - id: dup\n    rule: One.\n  - id: dup\n    rule: Two.\n",
    );
    const logger = createMockLogger();
    await generate([createCheck({ name: "other" })], logger);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('more than one rule with the id "dup"'),
    );
  });

  it("is targeted by a check aimed at either Kiro target", () => {
    expect(
      KiroCheck.isTargetedByRulesyncCheck(
        createCheck({ name: "a", frontmatter: { targets: ["*"] } }),
      ),
    ).toBe(true);
    expect(
      KiroCheck.isTargetedByRulesyncCheck(
        createCheck({ name: "a", frontmatter: { targets: ["kiro-cli"] } }),
      ),
    ).toBe(true);
    expect(
      KiroCheck.isTargetedByRulesyncCheck(
        createCheck({ name: "a", frontmatter: { targets: ["kiro-ide"] } }),
      ),
    ).toBe(true);
    expect(
      KiroCheck.isTargetedByRulesyncCheck(
        createCheck({ name: "a", frontmatter: { targets: ["cursor"] } }),
      ),
    ).toBe(false);
  });

  it("imports one check per custom rule and round-trips through generate", async () => {
    await writeFileContent(
      join(testDir, RULES_PATH),
      [
        "custom-rules:",
        "  - id: Handler_Input",
        "    rule: Validate request bodies.",
        "    blocking: true",
        "    file-patterns: ['src/handlers/**/*.ts']",
        "  - id: no-id-rule-skipped",
        "  - rule: no id, skipped",
        "",
      ].join("\n"),
    );
    const imported = (
      await KiroCheck.fromFile({ outputRoot: testDir, relativeFilePath: RULES_PATH })
    ).toRulesyncChecks();

    expect(imported).toHaveLength(1);
    expect(imported[0]?.getRelativeFilePath()).toBe("handler-input.md");
    expect(imported[0]?.getBody()).toBe("Validate request bodies.");
    expect(imported[0]?.getFrontmatter()).toMatchObject({
      targets: ["*"],
      kiro: { id: "Handler_Input", blocking: true, filePatterns: ["src/handlers/**/*.ts"] },
    });

    const before = await readFileContent(join(testDir, RULES_PATH));
    await generate(imported);
    const after = loadYaml(await readFileContent(join(testDir, RULES_PATH))) as {
      "custom-rules": unknown[];
    };
    expect(after["custom-rules"][0]).toEqual(
      (loadYaml(before) as { "custom-rules": unknown[] })["custom-rules"][0],
    );
  });
});
