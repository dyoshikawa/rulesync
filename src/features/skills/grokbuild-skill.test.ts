import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { GROKBUILD_SKILLS_DIR_PATH } from "../../constants/grokbuild-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { stringifyFrontmatter } from "../../utils/frontmatter.js";
import { GrokbuildSkill } from "./grokbuild-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("GrokbuildSkill", () => {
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

  describe("getSettablePaths", () => {
    it("discovers skills under .grok/skills", () => {
      expect(GrokbuildSkill.getSettablePaths().relativeDirPath).toBe(".grok/skills");
    });

    it("uses the same relative path in global mode (resolved by outputRoot)", () => {
      expect(GrokbuildSkill.getSettablePaths({ global: true }).relativeDirPath).toBe(
        ".grok/skills",
      );
    });
  });

  describe("fromRulesyncSkill", () => {
    it("creates a SKILL.md skill with name and description under .grok/skills", () => {
      const rulesyncSkill = new RulesyncSkill({
        dirName: "greet",
        frontmatter: { name: "greet", description: "Greet the user", targets: ["*"] },
        body: "Say hello.",
      });

      const grokbuildSkill = GrokbuildSkill.fromRulesyncSkill({
        outputRoot: testDir,
        rulesyncSkill,
      });
      const frontmatter = grokbuildSkill.getFrontmatter();

      expect(frontmatter.name).toBe("greet");
      expect(frontmatter.description).toBe("Greet the user");
      expect(grokbuildSkill.getDirName()).toBe("greet");
      expect(grokbuildSkill.getBody()).toBe("Say hello.");
    });
  });

  describe("toRulesyncSkill", () => {
    it("converts back to a rulesync skill targeting all tools", () => {
      const grokbuildSkill = new GrokbuildSkill({
        outputRoot: testDir,
        dirName: "greet",
        frontmatter: { name: "greet", description: "Greet the user" },
        body: "Say hello.",
      });

      const rulesyncSkill = grokbuildSkill.toRulesyncSkill();
      const frontmatter = rulesyncSkill.getFrontmatter();

      expect(frontmatter.name).toBe("greet");
      expect(frontmatter.description).toBe("Greet the user");
      expect(frontmatter.targets).toEqual(["*"]);
    });
  });

  describe("isTargetedByRulesyncSkill", () => {
    it("targets skills for grokbuild and for all tools (*)", () => {
      const grok = new RulesyncSkill({
        dirName: "s",
        frontmatter: { name: "s", description: "d", targets: ["grokbuild"] },
        body: "b",
      });
      const all = new RulesyncSkill({
        dirName: "s",
        frontmatter: { name: "s", description: "d", targets: ["*"] },
        body: "b",
      });
      const other = new RulesyncSkill({
        dirName: "s",
        frontmatter: { name: "s", description: "d", targets: ["cursor"] },
        body: "b",
      });

      expect(GrokbuildSkill.isTargetedByRulesyncSkill(grok)).toBe(true);
      expect(GrokbuildSkill.isTargetedByRulesyncSkill(all)).toBe(true);
      expect(GrokbuildSkill.isTargetedByRulesyncSkill(other)).toBe(false);
    });
  });

  describe("validate", () => {
    it("succeeds for a well-formed skill", () => {
      const grokbuildSkill = new GrokbuildSkill({
        outputRoot: testDir,
        dirName: "greet",
        frontmatter: { name: "greet", description: "Greet the user" },
        body: "Say hello.",
        validate: false,
      });

      const result = grokbuildSkill.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("global mode output", () => {
    // Unit-level global coverage: with `global: true` the adapter targets the
    // canonical `.grok/skills` root (relative to the supplied outputRoot) and
    // round-trips a SKILL.md. The actual `~/` home-directory resolution happens
    // in the SkillsProcessor and is covered by the e2e skills global-mode
    // matrix; here outputRoot stands in for the resolved home directory.
    let homeDir: string;
    let homeCleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir: homeDir, cleanup: homeCleanup } = await setupTestDirectory({ home: true }));
    });

    afterEach(async () => {
      await homeCleanup();
    });

    it("generates a global skill into <outputRoot>/.grok/skills/<name>/SKILL.md and reads it back", async () => {
      // outputRoot stands in for the resolved home directory; the adapter writes
      // `<outputRoot>/.grok/skills/<name>/SKILL.md` in global mode.
      const rulesyncSkill = new RulesyncSkill({
        dirName: "greet",
        frontmatter: { name: "greet", description: "Greet the user", targets: ["*"] },
        body: "Say hello.",
      });

      const grokbuildSkill = GrokbuildSkill.fromRulesyncSkill({
        outputRoot: homeDir,
        rulesyncSkill,
        global: true,
      });

      // The skill targets the canonical `.grok/skills` root for both project and
      // global modes; the global location differs only via outputRoot.
      expect(grokbuildSkill.getRelativeDirPath()).toBe(GROKBUILD_SKILLS_DIR_PATH);
      expect(grokbuildSkill.getGlobal()).toBe(true);

      // Write the generated SKILL.md to its resolved global location.
      const skillDir = join(homeDir, GROKBUILD_SKILLS_DIR_PATH, grokbuildSkill.getDirName());
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        stringifyFrontmatter(grokbuildSkill.getBody(), grokbuildSkill.getFrontmatter()),
      );

      // Read it back from the pseudo-home directory in global mode.
      const readBack = await GrokbuildSkill.fromDir({
        outputRoot: homeDir,
        dirName: "greet",
        global: true,
      });

      expect(readBack.getGlobal()).toBe(true);
      expect(readBack.getRelativeDirPath()).toBe(GROKBUILD_SKILLS_DIR_PATH);
      expect(readBack.getDirName()).toBe("greet");
      expect(readBack.getBody()).toBe("Say hello.");
      const frontmatter = readBack.getFrontmatter();
      expect(frontmatter.name).toBe("greet");
      expect(frontmatter.description).toBe("Greet the user");
    });
  });
});

function buildGrokbuildSkill(frontmatter: Record<string, unknown>): GrokbuildSkill {
  return GrokbuildSkill.fromRulesyncSkill({
    rulesyncSkill: new RulesyncSkill({
      relativeDirPath: ".rulesync/skills",
      dirName: "sample",
      frontmatter: { name: "sample", description: "Sample", targets: ["*"], ...frontmatter },
      body: "Body.",
    }),
  });
}

describe("GrokbuildSkill invocation flags", () => {
  it("carries the shared flags Grok honours", () => {
    // A skill with `user-invocable: false` is hidden from the skill tool, and
    // `disable-model-invocation: true` blocks auto-invocation.
    const frontmatter = buildGrokbuildSkill({
      "user-invocable": false,
      "disable-model-invocation": true,
    }).getFrontmatter();

    expect(frontmatter["user-invocable"]).toBe(false);
    expect(frontmatter["disable-model-invocation"]).toBe(true);
  });

  it("lets the grokbuild section override the shared default", () => {
    const frontmatter = buildGrokbuildSkill({
      "disable-model-invocation": true,
      grokbuild: { "disable-model-invocation": false },
    }).getFrontmatter();

    expect(frontmatter["disable-model-invocation"]).toBe(false);
  });

  it("takes a restriction stated only in the grokbuild section", () => {
    // The direction that matters: the section is the only place the flag is set,
    // so reading the root alone would drop the restriction entirely.
    const frontmatter = buildGrokbuildSkill({
      grokbuild: { "user-invocable": false },
    }).getFrontmatter();

    expect(frontmatter["user-invocable"]).toBe(false);
  });

  it("omits both when neither is set", () => {
    const frontmatter = buildGrokbuildSkill({}).getFrontmatter();

    expect(frontmatter["user-invocable"]).toBeUndefined();
    expect(frontmatter["disable-model-invocation"]).toBeUndefined();
  });

  it("reads both back on import", () => {
    const skill = new GrokbuildSkill({
      dirName: "sample",
      frontmatter: {
        name: "sample",
        description: "Sample",
        "user-invocable": false,
        "disable-model-invocation": true,
      },
      body: "Body.",
    });

    const imported = skill.toRulesyncSkill().getFrontmatter();
    // Into the `grokbuild` section: the root is the shared default for every tool
    // that honours these flags, so importing there would apply Grok's setting
    // to Claude Code, Cursor, Zed and the rest.
    expect(imported.grokbuild).toEqual({
      "user-invocable": false,
      "disable-model-invocation": true,
    });
    expect(imported["user-invocable"]).toBeUndefined();
    expect(imported["disable-model-invocation"]).toBeUndefined();
  });
});

describe("GrokbuildSkill paths", () => {
  // Grok's `parse_skill_paths` accepts a YAML list or a comma-separated string
  // and keeps the skill out of the listing until a tool touches a matching file.
  // https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-tools/src/implementations/skills/discovery.rs
  it("emits the grokbuild section's paths as authored, list or string", () => {
    expect(
      buildGrokbuildSkill({ grokbuild: { paths: ["src/api/**", "*.sql"] } }).getFrontmatter().paths,
    ).toEqual(["src/api/**", "*.sql"]);
    expect(
      buildGrokbuildSkill({ grokbuild: { paths: "src/api/**, *.sql" } }).getFrontmatter().paths,
    ).toBe("src/api/**, *.sql");
  });

  it("does not read paths from another tool's section or emit it when unset", () => {
    // `paths` has no root-level shared default: Claude Code, Cursor and Qwen
    // Code each carry their own, so a value authored for one of them must not
    // gate the Grok skill.
    expect(
      buildGrokbuildSkill({ claudecode: { paths: ["src/**"] } }).getFrontmatter().paths,
    ).toBeUndefined();
    expect(buildGrokbuildSkill({}).getFrontmatter().paths).toBeUndefined();
  });

  it("reads paths back into the grokbuild section on import", () => {
    const skill = new GrokbuildSkill({
      dirName: "sample",
      frontmatter: {
        name: "sample",
        description: "Sample",
        paths: ["src/api/**"],
      },
      body: "Body.",
    });

    const imported = skill.toRulesyncSkill().getFrontmatter();
    expect(imported.grokbuild).toEqual({ paths: ["src/api/**"] });
    expect(imported.paths).toBeUndefined();
  });
});

describe("GrokbuildSkill optional frontmatter fields", () => {
  // The optional fields Grok's skill parser reads besides the invocation flags.
  // https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md
  const grokbuildSection = {
    "when-to-use": "When the user asks to deploy",
    "allowed-tools": ["Bash", "Read"],
    "argument-hint": "[environment]",
    model: "grok-code-fast-1",
    effort: "high",
    license: "Apache-2.0",
    compatibility: "Requires git",
    metadata: { author: "example-org", "short-description": "Deploy" },
  };

  it("emits the grokbuild section's fields verbatim", () => {
    const frontmatter = buildGrokbuildSkill({ grokbuild: grokbuildSection }).getFrontmatter();

    expect(frontmatter).toEqual({ name: "sample", description: "Sample", ...grokbuildSection });
  });

  it("keeps the when_to_use spelling and unknown keys as authored", () => {
    const frontmatter = buildGrokbuildSkill({
      grokbuild: { when_to_use: "When deploying", origin: "example" },
    }).getFrontmatter();

    expect(frontmatter.when_to_use).toBe("When deploying");
    expect(frontmatter["when-to-use"]).toBeUndefined();
    expect(frontmatter.origin).toBe("example");
  });

  it("falls back to the root packaging fields and lets the section override them", () => {
    const frontmatter = buildGrokbuildSkill({
      license: "MIT",
      compatibility: "Requires jq",
      metadata: { author: "root" },
      grokbuild: { metadata: { author: "grok" } },
    }).getFrontmatter();

    expect(frontmatter.license).toBe("MIT");
    expect(frontmatter.compatibility).toBe("Requires jq");
    expect(frontmatter.metadata).toEqual({ author: "grok" });
  });

  it("does not read the fields from another tool's section", () => {
    const frontmatter = buildGrokbuildSkill({
      claudecode: { model: "opus", "allowed-tools": ["Bash"], when_to_use: "Never" },
    }).getFrontmatter();

    expect(frontmatter).toEqual({ name: "sample", description: "Sample" });
  });

  it("reads every field back into the grokbuild section on import", () => {
    const skill = new GrokbuildSkill({
      dirName: "sample",
      frontmatter: {
        name: "sample",
        description: "Sample",
        ...grokbuildSection,
        when_to_use: "Alias",
        origin: "example",
      },
      body: "Body.",
    });

    const imported = skill.toRulesyncSkill().getFrontmatter();
    expect(imported.grokbuild).toEqual({
      ...grokbuildSection,
      when_to_use: "Alias",
      origin: "example",
    });
    expect(imported.license).toBeUndefined();
    expect(imported.metadata).toBeUndefined();
  });

  it("round-trips the fields through import and generate", () => {
    const skill = new GrokbuildSkill({
      dirName: "sample",
      frontmatter: { name: "sample", description: "Sample", ...grokbuildSection },
      body: "Body.",
    });

    const regenerated = GrokbuildSkill.fromRulesyncSkill({
      rulesyncSkill: skill.toRulesyncSkill(),
    }).getFrontmatter();
    expect(regenerated).toEqual({ name: "sample", description: "Sample", ...grokbuildSection });
  });
});
