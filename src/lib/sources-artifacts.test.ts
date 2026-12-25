import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { writeFileBuffer } from "../utils/file.js";
import {
  checkLockedSkillsAreValid,
  shouldSkipFile,
  shouldSkipSkill,
  writeSkillAndComputeIntegrity,
} from "./sources-artifacts.js";
import { computeSkillIntegrity } from "./sources-lock.js";

// Every C0/C1 control character and the bidi controls a terminal acts on.
const isRawControl = (code: number): boolean =>
  code <= 0x1f ||
  (code >= 0x7f && code <= 0x9f) ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069);

const hasRawControl = (text: string): boolean =>
  [...text].some((character) => isRawControl(character.codePointAt(0) ?? 0));

const loggedText = (logger: ReturnType<typeof createMockLogger>): string =>
  [logger.warn, logger.info, logger.debug]
    .flatMap((fn) => fn.mock.calls.map((call) => String(call[0])))
    .join(" ");

describe("shouldSkipSkill", () => {
  const baseParams = {
    sourceKey: "https://example.com/repo",
    localSkillNames: new Set<string>(),
    alreadyFetchedSkillNames: new Set<string>(),
  };

  it.each([
    ["an ESC sequence", "notes\u001b[2K-forged"],
    ["a C1 CSI and an OSC 8 opener", "notes\u009b2K\u001b]8;;https:example.invalid\u001b"],
    ["a right-to-left override", `notes${String.fromCodePoint(0x202e)}gpj`],
    ["a zero-width space", `pd${String.fromCodePoint(0x200b)}f`],
  ])("skips a remote skill whose name holds %s and logs no raw control bytes", (_label, name) => {
    const logger = createMockLogger();

    expect(shouldSkipSkill({ ...baseParams, skillName: name, logger })).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("unsafe name"));
    expect(hasRawControl(loggedText(logger))).toBe(false);
  });

  it("skips a remote skill whose name Windows folds onto another", () => {
    const logger = createMockLogger();

    expect(shouldSkipSkill({ ...baseParams, skillName: "deploy.", logger })).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Windows resolves it"));
  });

  it("keeps an ordinary skill name", () => {
    const logger = createMockLogger();

    expect(shouldSkipSkill({ ...baseParams, skillName: "pdf-tools", logger })).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("quotes a traversal name without its control characters", () => {
    const logger = createMockLogger();

    expect(shouldSkipSkill({ ...baseParams, skillName: "..\u001b[2K", logger })).toBe(true);
    expect(hasRawControl(loggedText(logger))).toBe(false);
  });
});

describe("shouldSkipFile", () => {
  const baseParams = {
    feature: "rules" as const,
    sourceKey: "https://example.com/repo",
    localNames: new Set<string>(),
    alreadyFetchedNames: new Set<string>(),
  };

  it("skips a remote rule whose name holds control characters and logs none of them", () => {
    const logger = createMockLogger();

    expect(shouldSkipFile({ ...baseParams, name: "style\u009b2K", logger })).toBe(true);
    expect(hasRawControl(loggedText(logger))).toBe(false);
  });

  it("keeps an ordinary rule name", () => {
    const logger = createMockLogger();

    expect(shouldSkipFile({ ...baseParams, name: "coding-style", logger })).toBe(false);
  });
});

describe("shouldSkipFile for commands and subagents", () => {
  it.each(["../escape", "a/b", "a\\b", "..", "__proto__"])(
    "skips a remote command named %j that could escape the curated directory",
    (name) => {
      const logger = createMockLogger();
      expect(
        shouldSkipFile({
          feature: "commands",
          name,
          sourceKey: "org/repo",
          localNames: new Set(),
          alreadyFetchedNames: new Set(),
          logger,
        }),
      ).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Skipping command"));
    },
  );

  it("lets a local subagent take precedence", () => {
    const logger = createMockLogger();
    expect(
      shouldSkipFile({
        feature: "subagents",
        name: "planner",
        sourceKey: "org/repo",
        localNames: new Set(["planner"]),
        alreadyFetchedNames: new Set(),
        logger,
      }),
    ).toBe(true);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining("local subagent takes precedence"),
    );
  });
});

describe("skills locked by a version that read every file as text", () => {
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);
  const damaged = Buffer.from(binary.toString("utf8"));
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  // The git and npm transports pass the files alone.
  it.each([
    { name: "a binary file", content: binary, message: /older Rulesync/ },
    // Those transports always kept the mark, so a lock without it is no older one.
    { name: "a dropped byte order mark", content: Buffer.from("\uFEFFa"), message: /tampered/ },
  ])("refuses a lock with the old hash of $name under --frozen", async ({ content, message }) => {
    const lockedText = new TextDecoder().decode(content);
    await expect(
      writeSkillAndComputeIntegrity({
        skillName: "demo",
        files: [{ relativePath: "asset", content }],
        curatedDir: testDir,
        locked: {
          resolvedRef: "sha",
          skills: {
            demo: { integrity: computeSkillIntegrity([{ path: "asset", content: lockedText }]) },
          },
          rules: {},
        },
        resolvedSha: "sha",
        sourceKey: "owner/repo",
        frozen: true,
        logger: createMockLogger(),
      }),
    ).rejects.toThrow(message);
  });

  it.each([
    { name: "a damaged binary file", content: damaged, refused: true },
    { name: "an intact binary file", content: binary, refused: false },
    { name: "text with a replacement character", content: Buffer.from("a \uFFFD"), refused: false },
  ])("turns down $name only when asked to", async ({ content, refused }) => {
    await writeFileBuffer(join(testDir, "demo", "asset"), content);
    const params = {
      curatedDir: testDir,
      skills: { demo: { integrity: computeSkillIntegrity([{ path: "asset", content }]) } },
    };

    expect(await checkLockedSkillsAreValid(params)).toBe(true);
    expect(await checkLockedSkillsAreValid({ ...params, refuseDamagedFiles: true })).toBe(!refused);
  });
});
