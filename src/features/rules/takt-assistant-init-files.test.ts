import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import {
  TAKT_INIT_FILE_MAX_BYTES,
  TAKT_INIT_FILES_MAX_TOTAL_BYTES,
  TaktAssistantInitFiles,
} from "./takt-assistant-init-files.js";

describe("TaktAssistantInitFiles", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const logger = { warn: vi.fn() };

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    logger.warn.mockReset();
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const configPath = (): string => join(testDir, ".takt", "config.yaml");
  const policy = (stem: string): string => `.takt/facets/policies/${stem}.md`;
  const register = (params: {
    instructions: string[];
    instructionByteLengths?: ReadonlyMap<string, number>;
    global?: boolean;
  }) =>
    TaktAssistantInitFiles.fromInstructions({
      outputRoot: testDir,
      logger: logger as never,
      ...params,
    });
  const parse = (file: TaktAssistantInitFiles | null): Record<string, unknown> =>
    load(file?.getFileContent() ?? "") as Record<string, unknown>;

  it("registers the policy facets in a new project config", async () => {
    const file = await register({ instructions: [policy("style"), policy("overview")] });

    expect(file?.getRelativeDirPath()).toBe(".takt");
    expect(file?.getRelativeFilePath()).toBe("config.yaml");
    expect(file?.isDeletable()).toBe(false);
    expect(parse(file)).toEqual({
      assistant: { init_files: [policy("overview"), policy("style")] },
    });
  });

  it("leaves out facets other than policies", async () => {
    const file = await register({
      instructions: [
        policy("style"),
        ".takt/facets/output-contracts/report.md",
        ".takt/workflows/rules/shared.md",
      ],
    });

    expect(parse(file)).toEqual({ assistant: { init_files: [policy("style")] } });
  });

  it("writes nothing at global scope, where Takt does not read the key", async () => {
    expect(await register({ instructions: [policy("style")], global: true })).toBeNull();
  });

  it("does not create a config file just to hold an empty list", async () => {
    expect(await register({ instructions: [] })).toBeNull();
  });

  it("keeps sibling settings and user entries, and rebuilds the rulesync subset", async () => {
    await writeFileContent(
      configPath(),
      [
        "provider: claude-sdk",
        "assistant:",
        "  formal_spec:",
        "    mode: Y/n",
        "  init_files:",
        "    - docs/assistant-context.md",
        "    - .takt/facets/policies/deleted.md",
        "    - ./.takt/facets/policies/style.md",
        "",
      ].join("\n"),
    );

    const file = await register({ instructions: [policy("style")] });

    expect(parse(file)).toEqual({
      provider: "claude-sdk",
      assistant: {
        formal_spec: { mode: "Y/n" },
        init_files: ["docs/assistant-context.md", policy("style")],
      },
    });
  });

  it("treats other spellings of a policy path as managed and keeps one copy of a user entry", async () => {
    await writeFileContent(
      configPath(),
      [
        "assistant:",
        "  init_files:",
        "    - docs/a.md",
        "    - docs/a.md",
        "    - .takt\\facets\\policies\\style.md",
        "",
      ].join("\n"),
    );

    const file = await register({ instructions: [policy("style")] });

    expect(parse(file)).toEqual({ assistant: { init_files: ["docs/a.md", policy("style")] } });
  });

  it("retracts the rulesync entries and an emptied assistant block", async () => {
    await writeFileContent(
      configPath(),
      "provider: claude-sdk\nassistant:\n  init_files:\n    - .takt/facets/policies/style.md\n",
    );

    const file = await register({ instructions: [] });

    expect(parse(file)).toEqual({ provider: "claude-sdk" });
  });

  it("leaves a config without an assistant block alone when there is nothing to register", async () => {
    await writeFileContent(configPath(), "provider: claude-sdk\n");

    expect(await register({ instructions: [] })).toBeNull();
  });

  it("stops at Takt's 16-file limit, counting the user's entries first", async () => {
    await writeFileContent(
      configPath(),
      `assistant:\n  init_files:\n${Array.from({ length: 14 }, (_, i) => `    - docs/user-${i}.md\n`).join("")}`,
    );

    const file = await register({ instructions: ["a", "b", "c"].map(policy) });

    const initFiles = (parse(file).assistant as { init_files: string[] }).init_files;
    expect(initFiles).toHaveLength(16);
    expect(initFiles.slice(-2)).toEqual([policy("a"), policy("b")]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(policy("c")));
  });

  it("leaves out a file over 256 KiB and files past the 1 MiB total", async () => {
    const instructions = ["big", "a", "b", "c", "d", "e"].map(policy);
    const sizes = new Map<string, number>([
      [policy("big"), TAKT_INIT_FILE_MAX_BYTES + 1],
      ...["a", "b", "c", "d", "e"].map((stem): [string, number] => [
        policy(stem),
        TAKT_INIT_FILES_MAX_TOTAL_BYTES / 4,
      ]),
    ]);

    const file = await register({ instructions, instructionByteLengths: sizes });

    expect(parse(file)).toEqual({
      assistant: { init_files: ["a", "b", "c", "d"].map(policy) },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(policy("big")));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(policy("e")));
  });
});
