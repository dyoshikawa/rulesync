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

  it("leaves the command of an empty argument list as it is", async () => {
    const { content, warnings } = await generate("codexcli", {
      hooks: { stop: [{ command: "npx prettier --write", args: [] }] },
    });

    expect(content).toContain('"npx prettier --write"');
    expect(warnings).toBe("");
  });

  it.each(["zero", "pi", "omp", "gajaecode"] as const)(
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
});
