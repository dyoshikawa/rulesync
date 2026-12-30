import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import {
  HooksProcessor,
  type HooksProcessorToolTarget,
  toolHooksFactories,
} from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("command hooks with args", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  async function generate(
    toolTarget: HooksProcessorToolTarget,
    config: Record<string, unknown>,
  ): Promise<{ content: string; warnings: string }> {
    const logger = createMockLogger();
    const processor = new HooksProcessor({
      logger,
      outputRoot: testDir,
      toolTarget,
      global: !toolHooksFactories.get(toolTarget)?.meta.supportsProject,
    });
    const files = await processor.convertRulesyncFilesToToolFiles([
      new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({ version: 1, ...config }),
        validate: true,
      }),
    ]);
    return {
      content: files.map((file) => file.getFileContent()).join("\n"),
      warnings: logger.warn.mock.calls.map(([message]) => String(message)).join("\n"),
    };
  }

  // Every target has at least one of these events.
  const onSharedEvents = (hook: Record<string, unknown>) => ({
    hooks: { preToolUse: [hook], sessionStart: [hook], stop: [hook] },
  });

  it.each([...toolHooksFactories.keys()])("keeps the arguments for %s", async (target) => {
    const { content, warnings } = await generate(
      target,
      onSharedEvents({ command: "interpreter", args: ["guard.sh", "two words"] }),
    );

    expect(content).toContain("interpreter");
    expect(content).toContain("guard.sh");
    // The Antigravity adapter gets its arguments encoded, with `+20` for a space.
    expect(content).toMatch(/two(?: |\+20)words/);
    expect(warnings).not.toContain('"args"');
  });

  it.each([...toolHooksFactories.entries()])(
    "never writes the command without its arguments for %s",
    async (target, factory) => {
      const { content, warnings } = await generate(
        target,
        onSharedEvents({ command: "interpreter", args: ["guard.sh", "$HOME"] }),
      );

      if (factory.supportsPerHookArgs) {
        expect(content).toContain("interpreter");
        expect(content).toContain("guard.sh");
        return;
      }
      expect(content).not.toContain("interpreter");
      expect(warnings).toContain('Skipped hook(s) whose "args" cannot be written');
      expect(warnings).toContain('preToolUse ("interpreter")');
    },
  );

  it("treats an override block like the shared hooks", async () => {
    const { content, warnings } = await generate("cursor", {
      hooks: {},
      cursor: {
        hooks: {
          preToolUse: [
            { command: "node", args: ["kept.js", "a b"] },
            { command: "node", args: ["dropped.js", "$X"] },
          ],
        },
      },
    });

    expect(JSON.parse(content).hooks.preToolUse).toEqual([
      expect.objectContaining({ command: 'node kept.js "a b"' }),
    ]);
    expect(warnings).toContain('preToolUse ("node")');
  });

  it("reports only hooks the target would have written", async () => {
    const unsafe = { command: "node", args: ["$X"] };
    const { content, warnings } = await generate("codexcli", {
      hooks: { preToolUse: [unsafe], worktreeCreate: [unsafe] },
      codexcli: { hooks: { preToolUse: [{ command: 'node "$X"' }] } },
    });

    expect(JSON.parse(content).hooks.PreToolUse[0].hooks[0].command).toBe('node "$X"');
    expect(warnings).not.toContain('"args"');
  });

  it("keeps control characters of an override event name out of the warning", async () => {
    const { warnings } = await generate("cursor", {
      hooks: {},
      cursor: { hooks: { "pre\u001b[31m\nX": [{ command: "node", args: ["$X"] }] } },
    });

    expect(warnings).toContain('Skipped hook(s) whose "args"');
    expect(warnings).not.toContain("\u001b");
  });

  it("lets commandWindows stop a hook only where it is written", async () => {
    const config = {
      hooks: { preToolUse: [{ command: "python3", commandWindows: "py -3", args: ["guard.py"] }] },
    };
    const cursor = await generate("cursor", config);
    expect(cursor.content).toContain('"python3 guard.py"');
    expect(cursor.warnings).not.toContain("Skipped hook(s)");

    const codexcli = await generate("codexcli", config);
    expect(codexcli.content).not.toContain("python3");
    expect(codexcli.warnings).toContain('because of its "commandWindows" "py -3"');
  });

  it("lets an empty override block replace the shared hooks on Hermes Agent", async () => {
    const { content } = await generate("hermesagent", {
      hooks: { preToolUse: [{ command: "shared.sh" }], postToolUse: [{ command: "kept.sh" }] },
      hermesagent: { hooks: { preToolUse: [] } },
    });
    expect(content).toContain("kept.sh");
    expect(content).not.toContain("shared.sh");
  });

  it("does not take a quoted argument for shell syntax on jcode", async () => {
    const quoted = await generate("jcode", {
      hooks: { preToolUse: [{ command: "node", args: ["a;b"] }] },
    });
    expect(quoted.warnings).not.toContain("shell syntax");

    for (const command of ['node "$HOME/x"', `a '"' ; b '"'`]) {
      const expanded = await generate("jcode", { hooks: { preToolUse: [{ command }] } });
      expect(expanded.warnings).toContain("shell syntax");
    }
  });

  it("leaves the command of an empty argument list as it is", async () => {
    const { content, warnings } = await generate("codexcli", {
      hooks: { stop: [{ command: "npx prettier --write", args: [] }] },
    });

    expect(content).toContain('"npx prettier --write"');
    expect(warnings).toBe("");
  });

  it.each(["zero", "fx", "pi", "omp", "gajaecode"] as const)(
    "warns for %s about a command that needs a shell next to args",
    async (target) => {
      const shellOnly = await generate(target, {
        hooks: { preToolUse: [{ command: "~/guard.sh", args: ["x"] }] },
      });
      expect(shellOnly.warnings).toContain("only a shell can run: preToolUse");

      const executable = await generate(target, {
        hooks: { preToolUse: [{ command: "guard.sh", args: ["~", "$HOME"] }] },
      });
      expect(executable.warnings).not.toContain("only a shell can run");
    },
  );

  it.each(["claudecode", "claudecode-plugin", "augmentcode", "qwencode", "grokbuild"] as const)(
    "warns for %s about a command that starts with ~ next to args",
    async (target) => {
      const warningsOf = async (hook: Record<string, unknown>) =>
        (await generate(target, { hooks: { preToolUse: [hook] } })).warnings;
      const warning = 'a "command" that starts with "~": preToolUse';

      expect(await warningsOf({ command: "~/guard.sh", args: ["x"] })).toContain(warning);
      expect(await warningsOf({ command: "~/guard.sh" })).not.toContain(warning);
      expect(await warningsOf({ command: "guard.sh", args: ["~/x"] })).not.toContain(warning);
      // Auggie runs a hook with an empty list through the shell.
      const empty = await warningsOf({ command: "~/guard.sh", args: [] });
      expect(empty.includes(warning)).toBe(target !== "augmentcode");
    },
  );

  it.each(["qoder", "qodercn", "copilotcli"] as const)(
    "does not claim that %s leaves ~ as it is, which is not known",
    async (target) => {
      const { warnings } = await generate(target, {
        hooks: { preToolUse: [{ command: "~/guard.sh", args: ["x"] }] },
      });
      expect(warnings).not.toContain("~");
    },
  );
});
