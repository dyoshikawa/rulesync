import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { LettacodeSubagent } from "./lettacode-subagent.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";

const agentsDir = join(".letta", "agents");

function buildRulesyncSubagent(
  frontmatter: Partial<RulesyncSubagentFrontmatter> & { name: string },
  fileName = "reviewer.md",
): RulesyncSubagent {
  return new RulesyncSubagent({
    relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    relativeFilePath: fileName,
    frontmatter: { targets: ["*"], ...frontmatter },
    body: "You review code.",
    validate: true,
  });
}

describe("LettacodeSubagent", () => {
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

  it("uses .letta/agents for both scopes", () => {
    expect(LettacodeSubagent.getSettablePaths()).toEqual({ relativeDirPath: agentsDir });
    expect(LettacodeSubagent.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: agentsDir,
    });
  });

  it("writes name, description and the lettacode section as frontmatter", () => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Reviews code",
        lettacode: { tools: "Glob, Grep, Read", model: "sonnet", memoryBlocks: "human, persona" },
      }),
    });

    expect(subagent.getFilePath()).toBe(join(testDir, agentsDir, "reviewer.md"));
    expect(subagent.getFileContent()).toBe(
      [
        "---",
        "name: reviewer",
        "description: Reviews code",
        "tools: Glob, Grep, Read",
        "model: sonnet",
        "memoryBlocks: human, persona",
        "---",
        "You review code.",
        "",
      ].join("\n"),
    );
  });

  it.each([
    ["a nested string ending in blank lines", { metadata: { a: "x\n\n" }, tools: "Read" }],
    ["a top-level string that starts with a space", { note: " x\n\n", tools: "Read" }],
    ["a nested string ending in blank lines as the last key", { metadata: { a: "x\n\n" } }],
    ["a string that starts with a space as the last key", { note: " x\n\n" }],
    ["a string with a carriage return", { note: "foo\rsandbox: none", tools: "Read" }],
    ["a string with another control character", { note: "a\u0007: b", tools: "Read" }],
  ])("round-trips %s", (_, lettacode) => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({ name: "reviewer", lettacode }),
    });

    expect(parseFrontmatter(subagent.getFileContent()).frontmatter).toEqual({
      name: "reviewer",
      ...lettacode,
    });
  });

  it.each(["tools\u3000", "tools:all"])("omits a key Letta Code reads as tools (%j)", (key) => {
    const logger = createMockLogger();
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Reviews code",
        lettacode: { [key]: "all", tools: "Read", memoryBlocks: "human" },
      }),
      logger,
    });

    const toolsLines = subagent
      .getFileContent()
      .split("\n")
      .filter((line) => line.split(":", 1)[0]?.trim() === "tools");
    expect(toolsLines).toEqual(["tools: Read"]);
    expect(parseFrontmatter(subagent.getFileContent()).frontmatter).toEqual({
      name: "reviewer",
      description: "Reviews code",
      tools: "Read",
      memoryBlocks: "human",
    });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(JSON.stringify(key)),
    );
    expect(subagent.getFrontmatter()).not.toHaveProperty(key);
  });

  it.each([
    [
      "\u3000tools",
      "---\n\u3000tools: all\nname: reviewer\ndescription: |-\n  Review: code\n' note': |-\n  A: B\ntools: Read\n",
    ],
    [
      ":tools",
      "---\nname: reviewer\ndescription: |-\n  Review: code\n' note': |-\n  A: B\n:tools: all\ntools: Read\n",
    ],
  ])("keeps %j, whose line Letta Code skips, out of a block scalar", (key, expected) => {
    const logger = createMockLogger();
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Review: code",
        lettacode: { " note": "A: B", [key]: "all", tools: "Read" },
      }),
      logger,
    });

    expect(subagent.getFileContent().startsWith(expected)).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns about plain misread keys it keeps without a plain, non-null clash", () => {
    const logger = createMockLogger();
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Reviews code",
        lettacode: {
          "mcp:server": "foo",
          "tools\u3000": "Read",
          tools: null,
          "tools: all": "quoted",
          true: "a",
          "true:b": "c",
          "---x": "d",
          "\u3000---x": "e",
        },
      }),
      logger,
    });

    expect(parseFrontmatter(subagent.getFileContent()).frontmatter).toMatchObject({
      "mcp:server": "foo",
      "tools\u3000": "Read",
      "tools: all": "quoted",
      true: "a",
      "true:b": "c",
      "---x": "d",
      "\u3000---x": "e",
    });
    expect(vi.mocked(logger.warn).mock.calls.map(([message]) => message)).toEqual(
      [
        'Letta Code reads frontmatter key "mcp:server" as "mcp".',
        'Letta Code reads frontmatter key "tools\u3000" as "tools".',
        'Letta Code reads frontmatter key "true:b" as "true".',
      ].map((warning) => expect.stringContaining(warning)),
    );
  });

  it.each([true, false])("bounds both misread key names in warnings (clash: %s)", (clashes) => {
    const logger = createMockLogger();
    const lettaKey = "a".repeat(100);
    const key = `${lettaKey}:b`;
    LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Reviews code",
        lettacode: { [key]: "x", ...(clashes ? { [lettaKey]: "y" } : {}) },
      }),
      logger,
    });

    const quoted = quoteValueForWarning(key);
    const read = quoteValueForWarning(lettaKey);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        clashes
          ? `key ${quoted} because Letta Code reads it as ${read}.`
          : `key ${quoted} as ${read}.`,
      ),
    );
  });

  it.each(["x\ud800y", "x\udc00y"])("round-trips %j through a written file", async (note) => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Reviews code",
        lettacode: { note, tools: "Read", emoji: "🙂" },
      }),
    });

    await ensureDir(join(testDir, agentsDir));
    await writeFileContent(subagent.getFilePath(), subagent.getFileContent());
    const imported = await LettacodeSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "reviewer.md",
    });

    expect(imported.getFrontmatter()).toEqual({
      name: "reviewer",
      description: "Reviews code",
      note,
      tools: "Read",
      emoji: "🙂",
    });
  });

  it("writes CRLF as LF, since Letta Code never decodes a quoted string", () => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        lettacode: { note: "a: b\r\nc" },
      }),
    });

    expect(subagent.getFileContent()).toContain("note: |-\n  a: b\n  c\n");
  });

  it("adds no blank line after a block scalar that drops the trailing ones", () => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({ name: "reviewer", lettacode: { note: "x\n\n" } }),
    });

    expect(subagent.getFileContent()).toContain("note: |-\n  x\n\n\n---\n");
  });

  it("writes a string YAML would quote as a block scalar, since Letta Code never unquotes", () => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Use when: reviewing # anything",
      }),
    });

    expect(subagent.getFileContent()).toContain(
      "description: |-\n  Use when: reviewing # anything\n---",
    );
  });

  it.each([
    ["---x", 1, "'---x': 1"],
    ["---x", "plain", "'---x': plain"],
    ["---x", "use: Read", "'---x': |-\n  use: Read"],
    ["a: b", "use: Read", "'a: b': |-\n  use: Read"],
    ["a\nb", "use: Read", '? "a\\nb"\n: |-\n  use: Read'],
  ])("round-trips key %j with value %j before tools", (key, value, yaml) => {
    const frontmatter = { [key]: value, tools: "Read" };
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({ name: "reviewer", lettacode: frontmatter }),
    });

    const content = subagent.getFileContent();
    expect(content).toContain(`\n${yaml}\ntools: Read\n`);
    expect(parseFrontmatter(content).frontmatter).toEqual({ name: "reviewer", ...frontmatter });
  });

  it("joins list values with ', ', since Letta Code ignores a YAML list", () => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Reviews code",
        lettacode: { tools: ["Read", "Grep"], skills: ["lint", "Bash(git: *)"] },
      }),
    });

    expect(subagent.getFileContent()).toContain(
      "tools: Read, Grep\nskills: |-\n  lint, Bash(git: *)\n---",
    );
  });

  it("writes a global subagent under the home directory's .letta/agents", () => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({ name: "reviewer", description: "Reviews code" }),
      global: true,
    });

    expect(subagent.getFilePath()).toBe(join(testDir, agentsDir, "reviewer.md"));
  });

  it("does not require a description for an empty-body overlay of a built-in subagent", () => {
    const logger = createMockLogger();
    LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: new RulesyncSubagent({
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "explore.md",
        frontmatter: { targets: ["*"], name: "explore", lettacode: { model: "haiku" } },
        body: "",
        validate: true,
      }),
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns about names and descriptions Letta Code would skip", () => {
    const logger = createMockLogger();
    LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({ name: "Code_Reviewer" }, "review\u202eer.md"),
      logger,
    });
    LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({ name: "codex", description: "Reserved" }),
      logger,
    });

    const messages = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(messages).toEqual([
      expect.stringMatching(/^Letta Code subagent "reviewer\.md": .*must start/),
      expect.stringMatching(/^Letta Code subagent "reviewer\.md": .*requires a description/),
      expect.stringMatching(/^Letta Code subagent "reviewer\.md": .*reserved by Letta Code/),
    ]);
  });

  it.each(["antigravity", "letta", "claude-code", "codex", "opencode", "cursor", "memory"])(
    "warns that the reserved name %s is skipped by Letta Code",
    (name) => {
      const logger = createMockLogger();
      LettacodeSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: agentsDir,
        rulesyncSubagent: buildRulesyncSubagent({ name, description: "Reserved" }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("reserved by Letta Code"));
    },
  );

  it("imports a subagent file, keeping extra keys under lettacode", async () => {
    await ensureDir(join(testDir, agentsDir));
    await writeFileContent(
      join(testDir, agentsDir, "reviewer.md"),
      "---\nname: reviewer\ndescription: Reviews code\ntools: Read\nmodel: sonnet\n---\n\nYou review code.\n",
    );

    const subagent = await LettacodeSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "reviewer.md",
    });
    const rulesync = subagent.toRulesyncSubagent();

    expect(rulesync.getFrontmatter()).toEqual({
      targets: ["*"],
      name: "reviewer",
      description: "Reviews code",
      lettacode: { tools: "Read", model: "sonnet" },
    });
    expect(rulesync.getBody()).toBe("You review code.");
  });

  it("round-trips the sandbox profile under lettacode", async () => {
    const subagent = LettacodeSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: agentsDir,
      rulesyncSubagent: buildRulesyncSubagent({
        name: "reviewer",
        description: "Reviews code",
        lettacode: { sandbox: "read-only" },
      }),
    });
    expect(subagent.getFileContent()).toContain("sandbox: read-only\n");

    await ensureDir(join(testDir, agentsDir));
    await writeFileContent(subagent.getFilePath(), subagent.getFileContent());
    const imported = await LettacodeSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "reviewer.md",
    });

    expect(imported.toRulesyncSubagent().getFrontmatter()).toEqual({
      targets: ["*"],
      name: "reviewer",
      description: "Reviews code",
      lettacode: { sandbox: "read-only" },
    });
  });

  it("is targeted by '*' and by lettacode", () => {
    expect(
      LettacodeSubagent.isTargetedByRulesyncSubagent(buildRulesyncSubagent({ name: "a" })),
    ).toBe(true);
    expect(
      LettacodeSubagent.isTargetedByRulesyncSubagent(
        buildRulesyncSubagent({ name: "a", targets: ["claudecode"] }),
      ),
    ).toBe(false);
  });
});
