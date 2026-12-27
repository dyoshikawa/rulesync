import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { HooksProcessor } from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

/** The generated content of every file a target writes for one `preToolUse` matcher. */
async function generate({
  toolTarget,
  matcher,
  event = "preToolUse",
}: {
  toolTarget: ToolTarget;
  matcher: string;
  event?: string;
}): Promise<string> {
  const outputRoot = "/nonexistent/rulesync-hook-matchers";
  const processor = new HooksProcessor({
    outputRoot,
    toolTarget,
    global: !HooksProcessor.getToolTargets({ global: false }).includes(toolTarget),
    logger: createMockLogger(),
  });
  const files = await processor.convertRulesyncFilesToToolFiles([
    new RulesyncHooks({
      outputRoot,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({ version: 1, hooks: { [event]: [{ command: "x", matcher }] } }),
      validate: false,
    }),
  ]);
  return files.map((file) => file.getFileContent()).join("\n");
}

// Tools that read a matcher as a regex, where a comma or a space is literal.
const REGEX_TARGETS = [
  "augmentcode",
  "augmentcode-plugin",
  "bob",
  "codebuddy",
  "codexcli",
  "codexcli-plugin",
  "commandcode",
  "continue",
  "copilot",
  "copilotcli",
  "copilotcli-plugin",
  "crush",
  "cursor",
  "devin",
  "devin-plugin",
  "fx",
  "gitlabduo",
  "goose",
  "grokbuild",
  "hermesagent",
  "junie",
  "kimchi",
  "kimi-code",
  "kimi-code-plugin",
  "lettacode",
  "openbitfun",
  "pool",
  "qoder",
  "qodercn",
  "reasonix",
  "tabnine",
  "trae",
  "zcode",
  "zcode-plugin",
] as const satisfies readonly ToolTarget[];

describe("hook matchers listing names, in tools that read them as a regex", () => {
  describe.each(REGEX_TARGETS)("%s", (toolTarget) => {
    it.each(["Edit, Write", "Edit | Write"])("should write %j as Edit|Write", async (matcher) => {
      const content = await generate({ toolTarget, matcher });
      expect(content).toContain("Edit|Write");
      expect(content).toBe(await generate({ toolTarget, matcher: "Edit|Write" }));
    });

    it("should keep a list the tool matched in part a regex", async () => {
      expect(await generate({ toolTarget, matcher: "Edit, Write|mcp__srv" })).toContain(
        "(?:Edit|Write)|mcp__srv",
      );
    });

    // Codex and others tie the approval of a hook to its text.
    it.each(["Edit|", " Edit ", "Edit|my-server", "mcp__.*"])(
      "should write %j as it is",
      async (matcher) => {
        expect(await generate({ toolTarget, matcher })).toContain(matcher);
      },
    );
  });

  it("should translate the names of a joined list for cortexcode", async () => {
    const content = await generate({ toolTarget: "cortexcode", matcher: "Edit, Write" });
    expect(content).toContain('"edit|write"');
  });

  it("should not turn a list into a regex on a Tabnine lifecycle event", async () => {
    const content = await generate({
      toolTarget: "tabnine",
      matcher: "startup, resume",
      event: "sessionStart",
    });
    expect(content).toContain('"startup, resume"');
  });

  it("should leave a comma in a Cursor shell command matcher", async () => {
    const content = await generate({
      toolTarget: "cursor",
      matcher: "rm, mv",
      event: "beforeShellExecution",
    });
    expect(content).toContain('"rm, mv"');
  });
});

describe("hook matchers listing names, in tools with their own list form", () => {
  it("should join a comma list for qwencode but keep a spaced one", async () => {
    const join = (matcher: string) => generate({ toolTarget: "qwencode", matcher });
    expect(await join("Edit, Write")).toContain('"Edit|Write"');
    expect(await join("Edit | Write")).toContain('"Edit | Write"');
  });

  it("should write a comma list as Codewhale conditions", async () => {
    const content = await generate({ toolTarget: "codewhale", matcher: "Edit, Write" });
    expect(content).toBe(await generate({ toolTarget: "codewhale", matcher: "Edit|Write" }));
    expect(content).toContain("Edit");
  });

  it("should run a Freehand bash hook for a comma list with Bash", async () => {
    const content = await generate({ toolTarget: "freehand", matcher: "Bash, Edit" });
    expect(content).toBe(await generate({ toolTarget: "freehand", matcher: "Bash" }));
  });

  // Claude Code and these tools read a comma list themselves.
  it.each(["claudecode", "factorydroid", "deepagents"] as const)(
    "should write a comma list as it is for %s",
    async (toolTarget) => {
      expect(await generate({ toolTarget, matcher: "Edit, Write" })).toContain('"Edit, Write"');
    },
  );
});
