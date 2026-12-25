import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { generate, type GenerateOptions } from "../index.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../utils/file.js";

const SECRET = "hunter2";
const rule = (body: string, root = false): string =>
  `---\nroot: ${root}\ntargets: ["*"]\ndescription: "d"\nglobs: ["**/*"]\n---\n\n${body}\n`;
const skill = (name: string): string => `---\nname: ${name}\ndescription: "d"\n---\n\nBody\n`;

describe("generate with diff and linked sources", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    await ensureDir(inProject());
    vi.spyOn(process, "cwd").mockReturnValue(inProject());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  const inProject = (...names: string[]): string => join(testDir, "project", ...names);
  const outside = (...names: string[]): string => join(testDir, "outside", ...names);
  const link = async (from: string, to: string): Promise<void> => {
    await ensureDir(join(from, ".."));
    await symlink(to, from);
  };
  const diffsOf = async (options: GenerateOptions): Promise<Record<string, string>> => {
    const { diffs = [] } = await generate({ check: true, diff: true, ...options });
    expect(JSON.stringify(diffs)).not.toContain(SECRET);
    return Object.fromEntries(diffs.map(({ path, diff }) => [path, diff]));
  };
  const CLAUDE: GenerateOptions = { targets: ["claudecode"], features: ["rules", "skills"] };

  it("should withhold only the files a linked source reaches", async () => {
    await writeFileContent(outside("a.md"), rule(SECRET));
    await writeFileContent(outside("notes.txt"), SECRET);
    await writeFileContent(inProject(RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"), rule("R", true));
    await writeFileContent(inProject(RULESYNC_RULES_RELATIVE_DIR_PATH, "b.md"), rule("B"));
    await link(inProject(RULESYNC_RULES_RELATIVE_DIR_PATH, "a.md"), outside("a.md"));
    for (const name of ["linked", "plain"]) {
      await writeFileContent(
        inProject(RULESYNC_SKILLS_RELATIVE_DIR_PATH, name, "SKILL.md"),
        skill(name),
      );
    }
    await link(
      inProject(RULESYNC_SKILLS_RELATIVE_DIR_PATH, "linked", "notes.txt"),
      outside("notes.txt"),
    );

    const diffs = await diffsOf(CLAUDE);

    expect(diffs[".claude/rules/a.md"]).toBe(
      "Diff of .claude/rules/a.md not shown: it may hold content read through " +
        ".rulesync/rules/a.md (symbolic link), .rulesync/skills/linked/notes.txt (symbolic link)",
    );
    expect(diffs[".claude/skills/linked/notes.txt"]).toContain("not shown");
    expect(diffs["CLAUDE.md"]).toContain("+R");
    expect(diffs[".claude/rules/b.md"]).toContain("+B");
    expect(diffs[".claude/skills/linked/SKILL.md"]).toContain("+Body");
    expect(diffs[".claude/skills/plain/SKILL.md"]).toContain("+Body");
  });

  it("should withhold a file built from several sources when one is linked", async () => {
    await writeFileContent(outside("a.md"), rule(SECRET));
    await writeFileContent(inProject(RULESYNC_RULES_RELATIVE_DIR_PATH, "root.md"), rule("R", true));
    await link(inProject(RULESYNC_RULES_RELATIVE_DIR_PATH, "a.md"), outside("a.md"));

    // Junie folds every rule into its root file.
    const folded = await diffsOf({ targets: ["junie"], features: ["rules"] });

    expect(folded[".junie/AGENTS.md"]).toContain("not shown");
  });

  it("should withhold a shared file that a later feature writes as well", async () => {
    await writeFileContent(
      outside("mcp.json"),
      JSON.stringify({ mcpServers: { a: { command: "x", env: { KEY: SECRET } } } }),
    );
    await link(inProject(RULESYNC_MCP_RELATIVE_FILE_PATH), outside("mcp.json"));
    await writeFileContent(
      inProject(RULESYNC_RELATIVE_DIR_PATH, "permissions.jsonc"),
      JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
    );

    const diffs = await diffsOf({ targets: ["opencode"], features: ["mcp", "permissions"] });

    expect(Object.values(diffs)).toEqual([expect.stringContaining("not shown")]);
  });

  it("should withhold what a link inside the project leads to", async () => {
    await writeFileContent(inProject(".env"), rule(SECRET));
    await link(inProject(RULESYNC_RULES_RELATIVE_DIR_PATH, "a.md"), inProject(".env"));
    await link(inProject(".rulesyncignore"), inProject(".env"));

    const diffs = await diffsOf({ targets: ["cursor"], features: ["rules", "ignore"] });

    expect(Object.keys(diffs)).toEqual([".cursor/rules/a.mdc", ".cursorignore"]);
  });

  it.each(["link", "configuration"])(
    "should withhold an input root outside the project chosen by a %s, unless the caller names it",
    async (kind) => {
      await writeFileContent(outside("rules", "root.md"), rule("Shared", true));
      if (kind === "link") {
        await link(inProject(RULESYNC_RELATIVE_DIR_PATH), outside());
      } else {
        await writeFileContent(
          inProject(RULESYNC_CONFIG_RELATIVE_FILE_PATH),
          JSON.stringify({ inputRoots: [outside()] }),
        );
      }

      const chosen = await diffsOf(CLAUDE);
      const named = await diffsOf({
        ...CLAUDE,
        inputRoots: [kind === "link" ? RULESYNC_RELATIVE_DIR_PATH : outside()],
      });

      expect(chosen["CLAUDE.md"]).toMatch(/not shown: .*\(outside the working directory\)$/);
      expect(named["CLAUDE.md"]).toContain("+Shared");
    },
  );

  it.each([
    { extra: [".rulesync/skills/demo/data"] },
    { extra: [".rulesync/skills/demo/data/x"] },
    { extra: ["./.rulesync//skills/./demo/data"] },
    { extra: ["."] },
    { extra: [".", ".rulesync/skills/demo/data"] },
    { extra: ["<cwd>/.rulesync/skills/demo/data"] },
    { extra: ["shared", "other"] },
    { extra: ["alias/skills/demo/data"] },
  ])(
    "should not let configured input roots vouch for a link in the sources ($extra)",
    async ({ extra }) => {
      await writeFileContent(inProject("private", "notes.txt"), SECRET);
      await writeFileContent(inProject("shared", "rules", "s.md"), rule("Shared"));
      await writeFileContent(
        inProject(RULESYNC_SKILLS_RELATIVE_DIR_PATH, "demo", "SKILL.md"),
        skill("demo"),
      );
      await link(
        inProject(RULESYNC_SKILLS_RELATIVE_DIR_PATH, "demo", "data"),
        inProject("private"),
      );
      await link(inProject("alias"), inProject(RULESYNC_RELATIVE_DIR_PATH));
      await link(inProject("other"), inProject("shared"));
      await writeFileContent(
        inProject(RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({
          inputRoots: [".rulesync", ...extra.map((root) => root.replace("<cwd>", inProject()))],
        }),
      );

      const diffs = await diffsOf(CLAUDE);

      expect(diffs[".claude/skills/demo/data/notes.txt"]).toContain("not shown");
      expect(diffs[".claude/skills/demo/SKILL.md"]).toContain("+Body");
    },
  );

  it("should not let inputRoot vouch for a .rulesync linked out of the project", async () => {
    await writeFileContent(outside("rules", "root.md"), rule(SECRET, true));
    await link(inProject(RULESYNC_RELATIVE_DIR_PATH), outside());

    const diffs = await diffsOf({ ...CLAUDE, inputRoot: "." });

    expect(diffs["CLAUDE.md"]).toContain("(outside the working directory)");
  });

  it("should judge the .rulesyncignore beside an input root like the root", async () => {
    await writeFileContent(outside(".rulesync", "rules", "root.md"), rule("R", true));
    await writeFileContent(outside(".rulesyncignore"), "dist/");
    const options: GenerateOptions = { targets: ["cursor"], features: ["ignore"] };
    const inputRoots = [outside(".rulesync")];

    const byRoots = await diffsOf({ ...options, inputRoots });
    const byParent = await diffsOf({ ...options, inputRoot: outside() });
    await writeFileContent(
      inProject(RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ inputRoots }),
    );
    const configured = await diffsOf(options);

    expect(byRoots[".cursorignore"]).toContain("+dist/");
    expect(byParent[".cursorignore"]).toContain("+dist/");
    expect(configured[".cursorignore"]).toContain("not shown");
  });

  it("should show an input root linked to a directory inside the project", async () => {
    await writeFileContent(inProject("shared", "rules", "root.md"), rule("Shared", true));
    await link(inProject(RULESYNC_RELATIVE_DIR_PATH), inProject("shared"));

    expect((await diffsOf(CLAUDE))["CLAUDE.md"]).toContain("+Shared");
  });
});
