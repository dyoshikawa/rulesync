import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH } from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../utils/file.js";
import {
  LOCKFILE_VERSION,
  computeRuleIntegrity,
  computeSkillIntegrity,
  createEmptyLock,
  getLockedFileFeatureState,
  getLockedFileNames,
  getLockedSkillNames,
  getLockKeyRepository,
  getLockedSource,
  migrateCredentialLockKeys,
  normalizeLockKey,
  normalizeSourceKey,
  readLockFile,
  renameLockedSource,
  resolveSourceLockKeys,
  setLockedSource,
  writeLockFile,
} from "./sources-lock.js";

const logger = createMockLogger();

const VALID_SHA = "a".repeat(40);

// Obviously-fake placeholder for a credential in a source URL.
const SECRET = "s3cr3t";

describe("sources-lock", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("createEmptyLock", () => {
    it("should return an empty lock structure", () => {
      const lock = createEmptyLock();
      expect(lock).toEqual({ lockfileVersion: 1, sources: {} });
    });
  });

  describe("rule entries", () => {
    it("should compute deterministic rule integrity", () => {
      expect(computeRuleIntegrity("same content")).toBe(computeRuleIntegrity("same content"));
      expect(computeRuleIntegrity("same content")).not.toBe(
        computeRuleIntegrity("different content"),
      );
    });

    it("should list locked rule names", () => {
      expect(
        getLockedFileNames(
          {
            rules: {
              "testing-guidelines": { integrity: "sha256-a" },
              "typescript-conventions": { integrity: "sha256-b" },
            },
          },
          "rules",
        ),
      ).toEqual(["testing-guidelines", "typescript-conventions"]);
    });
  });

  describe("command and subagent entries", () => {
    const entry = {
      resolvedRef: VALID_SHA,
      skills: {},
      commands: { review: { integrity: "sha256-c" } },
      commandSelection: ["review"],
      commandsPath: "commands",
      resolvedCommandNames: ["review"],
      subagents: { planner: { integrity: "sha256-s" } },
      subagentSelection: ["*"],
      subagentsPath: "agents",
      resolvedSubagentNames: ["planner"],
    };

    it("should read each per-file feature's fields by feature", () => {
      expect(getLockedFileFeatureState(entry, "commands")).toEqual({
        items: { review: { integrity: "sha256-c" } },
        selection: ["review"],
        path: "commands",
        resolvedNames: ["review"],
      });
      expect(getLockedFileNames(entry, "subagents")).toEqual(["planner"]);
      expect(getLockedFileNames(entry, "rules")).toEqual([]);
    });
  });

  describe("readLockFile", () => {
    let testDir: string;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir, cleanup } = await setupTestDirectory());
      vi.spyOn(process, "cwd").mockReturnValue(testDir);
    });

    afterEach(async () => {
      await cleanup();
    });

    it("should keep command and subagent fields without bumping the lockfile version", async () => {
      const content = {
        lockfileVersion: 1,
        sources: {
          "org/repo": {
            resolvedRef: VALID_SHA,
            skills: {},
            commands: { review: { integrity: "sha256-c" } },
            commandSelection: ["review"],
            commandsPath: "commands",
            resolvedCommandNames: ["review"],
          },
          "org/old": { resolvedRef: VALID_SHA, skills: { a: { integrity: "sha256-a" } } },
        },
      };
      await writeFileContent(
        join(testDir, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH),
        JSON.stringify(content),
      );

      const lock = await readLockFile({ logger, projectRoot: testDir });

      expect(LOCKFILE_VERSION).toBe(1);
      expect(lock).toEqual(content);
    });

    it("should return empty lock when file does not exist", async () => {
      const lock = await readLockFile({ logger, projectRoot: testDir });
      expect(lock).toEqual({ lockfileVersion: 1, sources: {} });
    });

    it("should parse a valid lockfile", async () => {
      const lockContent = JSON.stringify({
        lockfileVersion: 1,
        sources: {
          "https://github.com/org/repo": {
            resolvedRef: VALID_SHA,
            skills: {
              "skill-a": { integrity: "sha256-abc" },
              "skill-b": { integrity: "sha256-def" },
            },
          },
        },
      });

      await writeFileContent(join(testDir, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH), lockContent);

      const lock = await readLockFile({ logger, projectRoot: testDir });

      expect(lock.sources["https://github.com/org/repo"]).toEqual({
        resolvedRef: VALID_SHA,
        skills: {
          "skill-a": { integrity: "sha256-abc" },
          "skill-b": { integrity: "sha256-def" },
        },
      });
    });

    it("should keep the pinned ref when the lockfile starts with a UTF-8 BOM", async () => {
      const lock = setLockedSource(createEmptyLock(), "org/repo", {
        resolvedRef: VALID_SHA,
        skills: {},
      });
      const lockPath = join(testDir, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH);
      await writeFileContent(lockPath, `\uFEFF${JSON.stringify(lock)}`);

      expect(await readLockFile({ logger, projectRoot: testDir })).toEqual(lock);
    });

    it("should still reject comments after a BOM", async () => {
      await writeFileContent(
        join(testDir, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH),
        '\uFEFF// comment\n{"lockfileVersion":1,"sources":{}}',
      );

      expect(await readLockFile({ logger, projectRoot: testDir })).toEqual(createEmptyLock());
      expect(logger.warn).toHaveBeenCalled();
    });

    it("should return empty lock for invalid JSON", async () => {
      await writeFileContent(join(testDir, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH), "not-json");

      const lock = await readLockFile({ logger, projectRoot: testDir });
      expect(lock).toEqual({ lockfileVersion: 1, sources: {} });
    });

    it("should return empty lock for invalid schema", async () => {
      await writeFileContent(
        join(testDir, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH),
        JSON.stringify({ wrong: "shape" }),
      );

      const lock = await readLockFile({ logger, projectRoot: testDir });
      expect(lock).toEqual({ lockfileVersion: 1, sources: {} });
    });

    it("should migrate legacy lockfile format", async () => {
      const legacyContent = JSON.stringify({
        sources: {
          "org/repo": {
            resolvedRef: "abc123",
            skills: ["skill-a", "skill-b"],
          },
        },
      });

      await writeFileContent(
        join(testDir, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH),
        legacyContent,
      );

      const lock = await readLockFile({ logger, projectRoot: testDir });

      expect(lock).toEqual({
        lockfileVersion: 1,
        sources: {
          "org/repo": {
            resolvedRef: "abc123",
            skills: {
              "skill-a": { integrity: "" },
              "skill-b": { integrity: "" },
            },
          },
        },
      });
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("Migrated legacy sources lockfile"),
      );
    });
  });

  describe("writeLockFile", () => {
    let testDir: string;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir, cleanup } = await setupTestDirectory());
      vi.spyOn(process, "cwd").mockReturnValue(testDir);
    });

    afterEach(async () => {
      await cleanup();
    });

    it("should write formatted JSON to the lockfile path", async () => {
      const lock = {
        lockfileVersion: LOCKFILE_VERSION,
        sources: {
          "https://github.com/org/repo": {
            resolvedRef: "abc123",
            skills: { "skill-a": { integrity: "sha256-x" } },
          },
        },
      };

      await writeLockFile({ logger, projectRoot: testDir, lock });

      const expectedPath = join(testDir, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH);
      const written = await readFileContent(expectedPath);
      expect(written).toBe(JSON.stringify(lock, null, 2) + "\n");
    });
  });

  describe("normalizeSourceKey", () => {
    it("should strip https://github.com/ prefix", () => {
      expect(normalizeSourceKey("https://github.com/org/repo")).toBe("org/repo");
    });

    it("should strip https://www.github.com/ prefix", () => {
      expect(normalizeSourceKey("https://www.github.com/org/repo")).toBe("org/repo");
    });

    it("should strip http://github.com/ prefix", () => {
      expect(normalizeSourceKey("http://github.com/org/repo")).toBe("org/repo");
    });

    it("should strip github: prefix", () => {
      expect(normalizeSourceKey("github:org/repo")).toBe("org/repo");
    });

    it("should remove trailing slashes", () => {
      expect(normalizeSourceKey("org/repo/")).toBe("org/repo");
      expect(normalizeSourceKey("org/repo///")).toBe("org/repo");
    });

    it("should remove .git suffix", () => {
      expect(normalizeSourceKey("https://github.com/org/repo.git")).toBe("org/repo");
    });

    it("should lowercase the key", () => {
      expect(normalizeSourceKey("Org/Repo")).toBe("org/repo");
      expect(normalizeSourceKey("https://github.com/ORG/REPO")).toBe("org/repo");
    });

    it("should leave shorthand format unchanged (except lowercase)", () => {
      expect(normalizeSourceKey("org/repo")).toBe("org/repo");
    });

    it("should handle combined transformations", () => {
      expect(normalizeSourceKey("https://github.com/ORG/Repo.git/")).toBe("org/repo");
    });

    it("should strip https://gitlab.com/ prefix", () => {
      expect(normalizeSourceKey("https://gitlab.com/org/repo")).toBe("org/repo");
    });

    it("should strip https://www.gitlab.com/ prefix", () => {
      expect(normalizeSourceKey("https://www.gitlab.com/org/repo")).toBe("org/repo");
    });

    it("should strip http://gitlab.com/ prefix", () => {
      expect(normalizeSourceKey("http://gitlab.com/org/repo")).toBe("org/repo");
    });

    it("should strip gitlab: prefix", () => {
      expect(normalizeSourceKey("gitlab:org/repo")).toBe("org/repo");
    });

    it("should strip the credentials of a source URL", () => {
      expect(normalizeSourceKey(`https://x-access-token:${SECRET}@github.com/Org/Repo.git`)).toBe(
        "org/repo",
      );
      expect(normalizeSourceKey(`https://${SECRET}@example.com/team/skills.git`)).toBe(
        "https://example.com/team/skills",
      );
      expect(normalizeSourceKey(`ssh://deploy:${SECRET}@example.com/team/skills.git`)).toBe(
        "ssh://example.com/team/skills",
      );
    });

    it("should keep the user name of an SSH remote, which is not a credential", () => {
      expect(normalizeSourceKey("ssh://git@example.com/team/skills.git")).toBe(
        "ssh://git@example.com/team/skills",
      );
      expect(normalizeSourceKey("git@example.com:team/skills.git")).toBe(
        "git@example.com:team/skills",
      );
    });
  });

  describe("credentials in a lock key", () => {
    const entry = { resolvedRef: VALID_SHA, skills: {} };
    const otherEntry = { resolvedRef: "b".repeat(40), skills: {} };

    it("finds an entry that an earlier version stored with the credentials", () => {
      const lock = {
        lockfileVersion: LOCKFILE_VERSION,
        sources: { [`https://user:${SECRET}@example.com/team/skills`]: entry },
      };

      expect(getLockedSource(lock, `https://user:${SECRET}@example.com/team/skills.git`)).toBe(
        entry,
      );
      expect(getLockedSource(lock, "https://example.com/team/skills.git")).toBe(entry);
    });

    it("stores an entry without the credentials, replacing the one stored with them", () => {
      const lock = {
        lockfileVersion: LOCKFILE_VERSION,
        sources: { [`https://user:${SECRET}@example.com/team/skills`]: entry },
      };

      const updated = setLockedSource(
        lock,
        normalizeSourceKey(`https://user:${SECRET}@example.com/team/skills.git`),
        otherEntry,
      );

      expect(updated.sources).toEqual({ "https://example.com/team/skills": otherEntry });
    });

    describe("migrateCredentialLockKeys", () => {
      const ALICE = `https://alice:${SECRET}@example.com/team/skills`;
      const BOB = `https://bob:${SECRET}2@example.com/team/skills`;
      const CLEAN = "https://example.com/team/skills";
      const aliceEntry = { resolvedRef: "a".repeat(40), requestedRef: "v1", skills: {} };
      const bobEntry = { resolvedRef: "b".repeat(40), requestedRef: "v2", skills: {} };
      const cleanEntry = { resolvedRef: "c".repeat(40), requestedRef: "main", skills: {} };
      const git = (source: string, ref?: string) => ({
        source,
        transport: "git" as const,
        ...(ref !== undefined && { ref }),
      });

      function migrate(
        sources: Parameters<typeof resolveSourceLockKeys>[0],
        stored: Record<string, typeof aliceEntry>,
      ) {
        const lock = { lockfileVersion: LOCKFILE_VERSION, sources: stored };
        return migrateCredentialLockKeys({
          lock,
          sources,
          lockKeys: resolveSourceLockKeys(sources),
        }).sources;
      }

      it("returns the same lock when no key carries credentials", () => {
        const lock = {
          lockfileVersion: LOCKFILE_VERSION,
          sources: { "org/repo": entry, "ssh://git@example.com/team/skills": otherEntry },
        };

        expect(migrateCredentialLockKeys({ lock, sources: [], lockKeys: [] })).toBe(lock);
      });

      it("moves the entry of a single declaration to its clean key", () => {
        expect(migrate([git(ALICE)], { [ALICE]: aliceEntry })).toEqual({ [CLEAN]: aliceEntry });
      });

      it("keeps two declarations that differ only in credentials apart", () => {
        expect(migrate([git(ALICE), git(BOB)], { [ALICE]: aliceEntry, [BOB]: bobEntry })).toEqual({
          [CLEAN]: aliceEntry,
          [`${CLEAN}#entry=2`]: bobEntry,
        });
      });

      it("keeps two declarations with credentials and different refs apart", () => {
        expect(
          migrate([git(ALICE, "v1"), git(BOB, "v2")], { [ALICE]: aliceEntry, [BOB]: bobEntry }),
        ).toEqual({ [`${CLEAN}#ref=v1`]: aliceEntry, [`${CLEAN}#ref=v2`]: bobEntry });
      });

      it.each([
        ["first", [git(CLEAN), git(BOB, "v2")]],
        ["second", [git(BOB, "v2"), git(CLEAN)]],
      ])(
        "leaves the entry of a declaration without credentials alone when it comes %s",
        (_position, sources) => {
          expect(migrate(sources, { [BOB]: bobEntry, [CLEAN]: aliceEntry })).toEqual({
            [CLEAN]: aliceEntry,
            [`${CLEAN}#ref=v2`]: bobEntry,
          });
        },
      );

      it("moves the qualified keys of one URL declared twice", () => {
        const sources = [git(ALICE, "v1"), git(ALICE, "v2")];

        expect(
          migrate(sources, { [`${ALICE}#ref=v1`]: aliceEntry, [`${ALICE}#ref=v2`]: bobEntry }),
        ).toEqual({ [`${CLEAN}#ref=v1`]: aliceEntry, [`${CLEAN}#ref=v2`]: bobEntry });
      });

      it("keeps a stale entry under a key of its own when a declaration owns its clean key", () => {
        // The credentials were rotated: no declaration wrote the stored key.
        // The entry stays, so that the artifacts it lists can be cleaned up.
        expect(migrate([git(ALICE)], { [BOB]: bobEntry })).toEqual({
          [`${CLEAN}#stale=1`]: bobEntry,
        });
        expect(
          migrate(
            [
              { ...git(ALICE), path: "a" },
              { ...git(CLEAN), path: "c" },
            ],
            { [ALICE]: aliceEntry, [BOB]: bobEntry, [CLEAN]: cleanEntry },
          ),
        ).toEqual({
          [`${CLEAN}#path=a`]: aliceEntry,
          [`${CLEAN}#path=c`]: cleanEntry,
          [CLEAN]: bobEntry,
        });
      });

      it("moves a declaration without credentials that follows one with them", () => {
        // Both used to be the only declaration of their repository.
        expect(
          migrate([git(ALICE), git(BOB), git(CLEAN)], {
            [ALICE]: aliceEntry,
            [BOB]: bobEntry,
            [CLEAN]: cleanEntry,
          }),
        ).toEqual({
          [CLEAN]: aliceEntry,
          [`${CLEAN}#entry=2`]: bobEntry,
          [`${CLEAN}#entry=3`]: cleanEntry,
        });
        expect(
          migrate([git(ALICE), git(CLEAN)], { [ALICE]: aliceEntry, [CLEAN]: cleanEntry }),
        ).toEqual({ [CLEAN]: aliceEntry, [`${CLEAN}#entry=2`]: cleanEntry });
      });

      it("puts a displaced entry without credentials under a key of its own", () => {
        // CLEAN is no longer declared, and the declaration left takes its key.
        expect(migrate([git(ALICE)], { [ALICE]: aliceEntry, [CLEAN]: cleanEntry })).toEqual({
          [CLEAN]: aliceEntry,
          [`${CLEAN}#stale=1`]: cleanEntry,
        });
      });

      it("moves a stale entry of an undeclared repository to its clean key", () => {
        expect(migrate([git("https://example.com/other/repo")], { [BOB]: bobEntry })).toEqual({
          [CLEAN]: bobEntry,
        });
      });
    });
  });

  describe("resolveSourceLockKeys", () => {
    it("should keep the bare key for a repository declared once", () => {
      expect(
        resolveSourceLockKeys([
          { source: "https://github.com/Org/Repo.git", path: "plugins/a/skills", ref: "main" },
          { source: "org/other" },
        ]),
      ).toEqual(["org/repo", "org/other"]);
    });

    it("should qualify each entry of a repository declared several times by its location", () => {
      expect(
        resolveSourceLockKeys([
          {
            source: "https://github.com/org/repo.git",
            ref: "main",
            path: "plugins/team-a/skills/",
          },
          { source: "org/repo", ref: "main", path: "plugins/team-b/skills" },
          { source: "org/repo", rules: ["*"], rulesPath: "exports/rules" },
          { source: "org/repo", skills: ["x"] },
        ]),
      ).toEqual([
        "org/repo#path=plugins/team-a/skills&ref=main",
        "org/repo#path=plugins/team-b/skills&ref=main",
        "org/repo#rulesPath=exports/rules",
        "org/repo",
      ]);
    });

    it("should qualify entries of the same repository by their commands and subagents paths", () => {
      expect(
        resolveSourceLockKeys([
          { source: "org/repo", commands: ["*"], commandsPath: "exports/commands" },
          { source: "org/repo", subagents: ["*"], subagentsPath: "exports/agents/" },
        ]),
      ).toEqual([
        "org/repo#commandsPath=exports/commands",
        "org/repo#subagentsPath=exports/agents",
      ]);
    });

    it("should tell apart entries declaring the same location by their order", () => {
      expect(
        resolveSourceLockKeys([
          { source: "org/repo", path: "skills", skills: ["a"] },
          { source: "org/repo", path: "skills", skills: ["b"] },
          { source: "org/repo", skills: ["c"] },
          { source: "org/repo", skills: ["d"] },
        ]),
      ).toEqual([
        "org/repo#path=skills",
        "org/repo#path=skills&entry=2",
        "org/repo",
        "org/repo#entry=2",
      ]);
    });

    it("should leave npm sources out of the repository grouping", () => {
      expect(
        resolveSourceLockKeys([
          { source: "org/repo", transport: "npm" },
          { source: "org/repo", path: "skills" },
        ]),
      ).toEqual(["org/repo", "org/repo"]);
    });

    it("should keep a qualifier verbatim while normalizing the repository part", () => {
      expect(normalizeLockKey("https://github.com/Org/Repo.git#path=Plugins/A")).toBe(
        "org/repo#path=Plugins/A",
      );
      expect(normalizeLockKey("https://github.com/Org/Repo.git")).toBe("org/repo");
    });

    it("should move an entry between a bare and a qualified key of its repository", () => {
      const entry = { resolvedRef: "a", skills: {} };
      const lock = setLockedSource(createEmptyLock(), "https://github.com/Org/Repo", entry);

      const moved = renameLockedSource({ lock, fromKey: "org/repo", toKey: "org/repo#path=x" });

      expect(moved.sources).toEqual({ "org/repo#path=x": entry });
      expect(renameLockedSource({ lock, fromKey: "org/missing", toKey: "org/x" })).toBe(lock);
      expect(getLockKeyRepository("https://github.com/Org/Repo.git#path=X")).toBe("org/repo");
    });

    it("should look up and set qualified entries independently of the bare entry", () => {
      const entry = (resolvedRef: string) => ({ resolvedRef, skills: {} });
      let lock = setLockedSource(createEmptyLock(), "org/repo", entry("bare"));
      lock = setLockedSource(lock, "org/repo#path=a", entry("a"));
      lock = setLockedSource(lock, "org/repo#path=b", entry("b"));

      expect(Object.keys(lock.sources)).toEqual(["org/repo", "org/repo#path=a", "org/repo#path=b"]);
      expect(getLockedSource(lock, "https://github.com/org/repo#path=a")?.resolvedRef).toBe("a");
      expect(getLockedSource(lock, "org/repo")?.resolvedRef).toBe("bare");
      expect(getLockedSource(lock, "org/repo#path=A")).toBeUndefined();
    });
  });

  describe("getLockedSource", () => {
    it("should return the locked entry for an existing source key", () => {
      const lock = {
        lockfileVersion: LOCKFILE_VERSION,
        sources: {
          "https://github.com/org/repo": {
            resolvedRef: "abc123",
            skills: { "skill-a": { integrity: "sha256-x" } },
          },
        },
      };

      const result = getLockedSource(lock, "https://github.com/org/repo");

      expect(result).toEqual({
        resolvedRef: "abc123",
        skills: { "skill-a": { integrity: "sha256-x" } },
      });
    });

    it("should return undefined for a missing source key", () => {
      const lock = { lockfileVersion: LOCKFILE_VERSION, sources: {} };

      const result = getLockedSource(lock, "https://github.com/org/repo");

      expect(result).toBeUndefined();
    });

    it("should find entry regardless of source format", () => {
      const lock = {
        lockfileVersion: LOCKFILE_VERSION,
        sources: {
          "org/repo": {
            resolvedRef: "abc123",
            skills: { "skill-a": { integrity: "sha256-x" } },
          },
        },
      };

      // Look up with URL format, should find shorthand key
      const result = getLockedSource(lock, "https://github.com/org/repo");
      expect(result).toEqual({
        resolvedRef: "abc123",
        skills: { "skill-a": { integrity: "sha256-x" } },
      });
    });
  });

  describe("setLockedSource", () => {
    it("should add a new source entry", () => {
      const lock = { lockfileVersion: LOCKFILE_VERSION, sources: {} };

      const result = setLockedSource(lock, "https://github.com/org/repo", {
        resolvedRef: "abc123",
        skills: { "skill-a": { integrity: "sha256-x" } },
      });

      expect(result.sources["org/repo"]).toEqual({
        resolvedRef: "abc123",
        skills: { "skill-a": { integrity: "sha256-x" } },
      });
    });

    it("should update an existing source entry", () => {
      const lock = {
        lockfileVersion: LOCKFILE_VERSION,
        sources: {
          "https://github.com/org/repo": {
            resolvedRef: "old-sha",
            skills: { "skill-a": { integrity: "sha256-x" } },
          },
        },
      };

      const result = setLockedSource(lock, "https://github.com/org/repo", {
        resolvedRef: "new-sha",
        skills: {
          "skill-a": { integrity: "sha256-x" },
          "skill-b": { integrity: "sha256-y" },
        },
      });

      expect(result.sources["org/repo"]).toEqual({
        resolvedRef: "new-sha",
        skills: {
          "skill-a": { integrity: "sha256-x" },
          "skill-b": { integrity: "sha256-y" },
        },
      });
    });

    it("should deduplicate entries with different formats for the same source", () => {
      const lock = {
        lockfileVersion: LOCKFILE_VERSION,
        sources: {
          "https://github.com/org/repo": {
            resolvedRef: "old-sha",
            skills: { "skill-a": { integrity: "sha256-x" } },
          },
        },
      };

      const result = setLockedSource(lock, "org/repo", {
        resolvedRef: "new-sha",
        skills: { "skill-b": { integrity: "sha256-y" } },
      });

      // Old URL-format entry should be removed, replaced with normalized key
      expect(result.sources["https://github.com/org/repo"]).toBeUndefined();
      expect(result.sources["org/repo"]).toEqual({
        resolvedRef: "new-sha",
        skills: { "skill-b": { integrity: "sha256-y" } },
      });
    });

    it("should not mutate the original lock", () => {
      const lock = { lockfileVersion: LOCKFILE_VERSION, sources: {} };
      const result = setLockedSource(lock, "key", { resolvedRef: "sha", skills: {} });

      expect(lock.sources).toEqual({});
      expect(result.sources["key"]).toBeDefined();
    });
  });

  describe("computeSkillIntegrity", () => {
    it("should produce deterministic hash for same content", () => {
      const filesA = [
        { path: "b.md", content: "hello" },
        { path: "a.md", content: "world" },
      ];
      const filesB = [
        { path: "a.md", content: "world" },
        { path: "b.md", content: "hello" },
      ];

      expect(computeSkillIntegrity(filesA)).toBe(computeSkillIntegrity(filesB));
    });

    it("should produce different hash for different content", () => {
      const filesA = [{ path: "a.md", content: "hello" }];
      const filesB = [{ path: "a.md", content: "world" }];

      expect(computeSkillIntegrity(filesA)).not.toBe(computeSkillIntegrity(filesB));
    });

    it("should return sha256- prefixed string", () => {
      const result = computeSkillIntegrity([{ path: "a.md", content: "test" }]);

      expect(result).toMatch(/^sha256-[0-9a-f]+$/);
    });
  });

  describe("getLockedSkillNames", () => {
    it("should return skill names from a locked source entry", () => {
      const entry = {
        resolvedRef: "sha",
        skills: {
          a: { integrity: "sha256-x" },
          b: { integrity: "sha256-y" },
        },
      };

      expect(getLockedSkillNames(entry)).toEqual(["a", "b"]);
    });

    it("should return empty array for entry with no skills", () => {
      const entry = {
        resolvedRef: "sha",
        skills: {},
      };

      expect(getLockedSkillNames(entry)).toEqual([]);
    });
  });
});
