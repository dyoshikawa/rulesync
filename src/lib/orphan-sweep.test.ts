import { symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { ensureDir } from "../utils/file.js";
import { createOrphanSweepPlan } from "./orphan-sweep.js";

describe("createOrphanSweepPlan", () => {
  describe("registerGenerated", () => {
    it("should report a registered path as generated", () => {
      const plan = createOrphanSweepPlan();

      plan.registerGenerated({ paths: [join("out", ".agents", "agents", "reviewer.md")] });

      expect(plan.isGenerated({ path: join("out", ".agents", "agents", "reviewer.md") })).toBe(
        true,
      );
      expect(plan.isGenerated({ path: join("out", ".agents", "agents", "other.md") })).toBe(false);
    });

    it("should match paths that resolve to the same file", () => {
      // Two targets reach one shared directory through different-but-equivalent
      // output roots, so a raw string comparison would miss the match and let
      // one target sweep away the other's file.
      const plan = createOrphanSweepPlan();

      plan.registerGenerated({ paths: [join("out", ".agents", "agents", "reviewer.md")] });

      expect(
        plan.isGenerated({
          path: join(resolve("out"), "nested", "..", ".agents", "agents", "reviewer.md"),
        }),
      ).toBe(true);
    });

    it("should accumulate across calls", () => {
      const plan = createOrphanSweepPlan();

      plan.registerGenerated({ paths: [join("out", "a.md")] });
      plan.registerGenerated({ paths: [join("out", "b.md")] });

      expect(plan.isGenerated({ path: join("out", "a.md") })).toBe(true);
      expect(plan.isGenerated({ path: join("out", "b.md") })).toBe(true);
    });
  });

  describe("run", () => {
    it("should run nothing before it is called", async () => {
      const plan = createOrphanSweepPlan();
      const sweep = vi.fn().mockResolvedValue(false);

      plan.defer({ sweep });
      expect(sweep).not.toHaveBeenCalled();

      await plan.run();
      expect(sweep).toHaveBeenCalledTimes(1);
    });

    it("should run the deferred sweeps in registration order", async () => {
      const plan = createOrphanSweepPlan();
      const order: string[] = [];

      plan.defer({
        sweep: async () => {
          order.push("first");
          return false;
        },
      });
      plan.defer({
        sweep: async () => {
          order.push("second");
          return false;
        },
      });

      await plan.run();

      expect(order).toEqual(["first", "second"]);
    });

    it("should report a diff when any sweep deleted something", async () => {
      const plan = createOrphanSweepPlan();

      plan.defer({ sweep: async () => false });
      plan.defer({ sweep: async () => true });

      await expect(plan.run()).resolves.toBe(true);
    });

    it("should report no diff when every sweep was a no-op", async () => {
      const plan = createOrphanSweepPlan();

      plan.defer({ sweep: async () => false });

      await expect(plan.run()).resolves.toBe(false);
    });

    it("should report no diff when nothing was deferred", async () => {
      await expect(createOrphanSweepPlan().run()).resolves.toBe(false);
    });

    it("should report a failed removal from any sweep, through a feature view or not", async () => {
      const plan = createOrphanSweepPlan();
      plan.defer({ sweep: async () => true, reportFailedRemoval: () => false });
      plan.forFeature("skills").defer({ sweep: async () => true, reportFailedRemoval: () => true });
      plan.defer({ sweep: async () => false });

      // Asked only once the sweeps have run.
      expect(plan.hasFailedRemoval()).toBe(false);
      await plan.run();
      expect(plan.hasFailedRemoval()).toBe(true);
      expect(plan.forFeature("rules").hasFailedRemoval()).toBe(true);

      const quiet = createOrphanSweepPlan();
      quiet
        .forFeature("rules")
        .defer({ sweep: async () => true, reportFailedRemoval: () => false });
      await quiet.run();
      expect(quiet.hasFailedRemoval()).toBe(false);
    });

    it("should attribute reported deletions to the feature they were deferred under", async () => {
      const plan = createOrphanSweepPlan();

      plan.forFeature("rules").defer({
        sweep: async () => true,
        reportDeleted: () => [
          { path: "b.md", kind: "file" },
          { path: "a.md", kind: "file" },
        ],
      });
      plan.forFeature("skills").defer({
        sweep: async () => true,
        reportDeleted: () => [{ path: ".claude/skills/old", kind: "directory" }],
      });
      plan.forFeature("rules").defer({
        sweep: async () => true,
        // A second output root or target reporting a path already listed.
        reportDeleted: () => [{ path: "a.md", kind: "file" }],
      });
      // Deferred on the plan itself: run, but attributed to no feature.
      plan.defer({
        sweep: async () => true,
        reportDeleted: () => [{ path: "x.md", kind: "file" }],
      });

      await plan.run();

      expect(Object.fromEntries(plan.getDeletedPathsByFeature())).toEqual({
        rules: [
          { path: "a.md", kind: "file" },
          { path: "b.md", kind: "file" },
        ],
        skills: [{ path: ".claude/skills/old", kind: "directory" }],
      });
    });

    it("should attribute files a sweep rewrote, and their key operations, to its feature", async () => {
      const plan = createOrphanSweepPlan();

      plan.forFeature("commands").defer({
        sweep: async () => true,
        reportWritten: () => ({
          paths: [".hermes/config.yaml"],
          keyOperations: [
            { action: "write", path: ".hermes/config.yaml", key: "plugins", keyPath: ["plugins"] },
          ],
        }),
      });
      plan.forFeature("commands").defer({
        sweep: async () => true,
        // A second output root reporting a path already listed.
        reportWritten: () => ({ paths: [".hermes/config.yaml"], keyOperations: [] }),
      });
      plan.forFeature("rules").defer({
        sweep: async () => false,
        reportWritten: () => ({ paths: [], keyOperations: [] }),
      });
      // Deferred on the plan itself: run, but attributed to no feature.
      plan.defer({
        sweep: async () => true,
        reportWritten: () => ({
          paths: ["x.yaml"],
          keyOperations: [{ action: "write", path: "x.yaml", key: "y", keyPath: ["y"] }],
        }),
      });

      await plan.run();

      expect(Object.fromEntries(plan.getSweepWrittenPathsByFeature())).toEqual({
        commands: [".hermes/config.yaml"],
      });
      expect(Object.fromEntries(plan.getKeyOperationsByFeature())).toEqual({
        commands: [
          { action: "write", path: ".hermes/config.yaml", key: "plugins", keyPath: ["plugins"] },
        ],
      });
    });

    it("should report key operations per feature, sorted by path then key, once each", () => {
      const plan = createOrphanSweepPlan();

      plan.forFeature("mcp").recordKeyOperations([
        {
          action: "write",
          path: ".codex/config.toml",
          key: "mcp_servers",
          keyPath: ["mcp_servers"],
        },
        { action: "delete", path: ".claude/settings.json", key: "hooks", keyPath: ["hooks"] },
      ]);
      // A second output root reporting the same operation.
      plan.forFeature("mcp").recordKeyOperations([
        {
          action: "write",
          path: ".codex/config.toml",
          key: "mcp_servers",
          keyPath: ["mcp_servers"],
        },
      ]);
      // Recorded on the plan itself: attributed to no feature.
      plan.recordKeyOperations([{ action: "write", path: "x.toml", key: "y", keyPath: ["y"] }]);

      expect(Object.fromEntries(plan.getKeyOperationsByFeature())).toEqual({
        mcp: [
          { action: "delete", path: ".claude/settings.json", key: "hooks", keyPath: ["hooks"] },
          {
            action: "write",
            path: ".codex/config.toml",
            key: "mcp_servers",
            keyPath: ["mcp_servers"],
          },
        ],
      });
    });

    it("should sort key paths segment by segment, a key before the keys below it", () => {
      const plan = createOrphanSweepPlan();
      const op = (keyPath: string[]) => ({
        action: "write" as const,
        path: ".claude/settings.json",
        key: keyPath[0]!,
        keyPath,
      });

      plan
        .forFeature("permissions")
        .recordKeyOperations([
          op(["permissionsX"]),
          op(["permissions", "deny"]),
          op(["permissions"]),
          op(["permissions", "allow"]),
        ]);

      expect(plan.getKeyOperationsByFeature().get("permissions")).toEqual([
        op(["permissions"]),
        op(["permissions", "allow"]),
        op(["permissions", "deny"]),
        op(["permissionsX"]),
      ]);
    });

    it("should keep key paths apart whatever characters their key names hold", () => {
      const plan = createOrphanSweepPlan();
      const op = (keyPath: string[]) => ({
        action: "write" as const,
        path: "x.json",
        key: keyPath[0]!,
        keyPath,
      });

      plan.forFeature("mcp").recordKeyOperations([op(["a\u0000b"]), op(["a", "b"])]);

      expect(plan.getKeyOperationsByFeature().get("mcp")).toEqual([
        op(["a", "b"]),
        op(["a\u0000b"]),
      ]);
    });

    it("should report a write's removals beside the sweeps' deletions, once each", async () => {
      const plan = createOrphanSweepPlan();

      plan.forFeature("mcp").recordDeletedPaths([{ path: ".codex/config.toml", kind: "file" }]);
      plan.forFeature("mcp").recordDeletedPaths([{ path: ".codex/config.toml", kind: "file" }]);
      plan.forFeature("mcp").defer({
        sweep: async () => true,
        reportDeleted: () => [{ path: ".agents/old.md", kind: "file" }],
      });
      // Recorded on the plan itself: attributed to no feature.
      plan.recordDeletedPaths([{ path: "x.json", kind: "file" }]);
      await plan.run();

      expect(Object.fromEntries(plan.getDeletedPathsByFeature())).toEqual({
        mcp: [
          { path: ".agents/old.md", kind: "file" },
          { path: ".codex/config.toml", kind: "file" },
        ],
      });
    });

    it("should share claims between a feature view and the plan", () => {
      const plan = createOrphanSweepPlan();

      plan.forFeature("rules").registerGenerated({ paths: [join("out", "a.md")] });

      expect(plan.isGenerated({ path: join("out", "a.md") })).toBe(true);
    });

    it("should not re-run a sweep on a second run", async () => {
      // `generate()` builds a fresh plan per run, so a second drain is never
      // part of the normal flow; draining once keeps it that way rather than
      // silently sweeping twice if a caller ever loops over one plan.
      const plan = createOrphanSweepPlan();
      const sweep = vi.fn().mockResolvedValue(true);

      plan.defer({ sweep });
      await plan.run();
      await expect(plan.run()).resolves.toBe(false);

      expect(sweep).toHaveBeenCalledTimes(1);
    });
  });

  describe("registerGeneratedTree", () => {
    it("should report a file inside a registered tree as generated", () => {
      const plan = createOrphanSweepPlan();

      plan.registerGeneratedTree({ paths: [join("out", ".agents", "skills", "review")] });

      expect(
        plan.isGenerated({ path: join("out", ".agents", "skills", "review", "SKILL.md") }),
      ).toBe(true);
      expect(
        plan.isGenerated({
          path: join("out", ".agents", "skills", "review", "reference", "notes.md"),
        }),
      ).toBe(true);
      expect(plan.isGenerated({ path: join("out", ".agents", "skills", "review") })).toBe(true);
    });

    it("should not report a sibling of a registered tree as generated", () => {
      const plan = createOrphanSweepPlan();

      plan.registerGeneratedTree({ paths: [join("out", ".agents", "skills", "review")] });

      expect(plan.isGenerated({ path: join("out", ".agents", "skills", "review-old") })).toBe(
        false,
      );
      expect(
        plan.isGenerated({ path: join("out", ".agents", "skills", "other", "SKILL.md") }),
      ).toBe(false);
    });

    it("should not claim the whole filesystem when handed a root path", () => {
      // `AiDir` rejects the names that could collapse a tree root this far, but a
      // claimed root would silence every sweep in the run, so the plan refuses to
      // widen a root path into a tree.
      const plan = createOrphanSweepPlan();
      const root = resolve("/");

      plan.registerGeneratedTree({ paths: [root] });

      expect(plan.isGenerated({ path: root })).toBe(true);
      expect(plan.isGenerated({ path: join(root, "anything", "at", "all.md") })).toBe(false);
    });

    it("should not claim the ancestors of a registered tree", () => {
      const plan = createOrphanSweepPlan();

      plan.registerGeneratedTree({ paths: [join("out", ".agents", "skills", "review")] });

      expect(plan.isGenerated({ path: join("out", ".agents", "skills") })).toBe(false);
    });
  });

  describe("isGeneratedExactly", () => {
    it("should not answer for a file merely inside a registered tree", async () => {
      // The sweep that looks inside a generated skill directory asks this: the
      // tree claim covers every candidate it could consider, so only the names
      // the run actually wrote may protect a file from it.
      const plan = createOrphanSweepPlan();
      const dirPath = join("out", ".agents", "skills", "review");

      plan.registerGeneratedTree({ paths: [dirPath] });
      plan.registerGenerated({ paths: [join(dirPath, "SKILL.md")] });

      expect(await plan.isGeneratedExactly({ path: join(dirPath, "SKILL.md") })).toBe(true);
      expect(await plan.isGeneratedExactly({ path: join(dirPath, "stale.md") })).toBe(false);
      // The tree claim still answers for the sweep that decides on directories.
      expect(plan.isGenerated({ path: join(dirPath, "stale.md") })).toBe(true);
    });
  });

  describe("rejectClaimed", () => {
    it("should keep only the items this run did not claim", async () => {
      const plan = createOrphanSweepPlan();
      const generated = join("out", ".agents", "agents", "reviewer.md");
      const insideTree = join("out", ".agents", "skills", "review", "SKILL.md");
      const orphan = join("out", ".agents", "agents", "left-over.md");

      plan.registerGenerated({ paths: [generated] });
      plan.registerGeneratedTree({ paths: [join("out", ".agents", "skills", "review")] });

      expect(
        await plan.rejectClaimed({
          items: [{ path: generated }, { path: insideTree }, { path: orphan }],
          getPath: (item) => item.path,
        }),
      ).toEqual([{ path: orphan }]);
    });
  });

  describe.skipIf(process.platform === "win32")("claims reached through a symbolic link", () => {
    // One output directory shared by two tools through a link, here
    // `~/.cursor/commands -> ~/.claude/commands`, is the same directory under
    // two spellings. A path only one tool generates must not read as the other
    // tool's orphan, or every `--delete` run deletes what the run just wrote.
    let testDir: string;
    let cleanup: () => Promise<void>;
    let claudeDir: string;
    let cursorDir: string;

    beforeEach(async () => {
      ({ testDir, cleanup } = await setupTestDirectory());
      claudeDir = join(testDir, "home", ".claude", "commands");
      cursorDir = join(testDir, "home", ".cursor", "commands");
    });

    afterEach(async () => {
      await cleanup();
    });

    it("should reject a candidate reached through a link to a claimed tree", async () => {
      await ensureDir(join(claudeDir, "only-claude"));
      await ensureDir(join(testDir, "home", ".cursor"));
      await symlink(claudeDir, cursorDir);
      const plan = createOrphanSweepPlan();

      plan.registerGeneratedTree({ paths: [join(claudeDir, "only-claude")] });

      expect(
        await plan.rejectClaimed({
          items: [join(cursorDir, "only-claude")],
          getPath: (path) => path,
        }),
      ).toEqual([]);
    });

    it("should reject a candidate whose claim was registered through a link", async () => {
      await ensureDir(join(cursorDir, "only-claude"));
      await ensureDir(join(testDir, "home", ".claude"));
      await symlink(cursorDir, claudeDir);
      const plan = createOrphanSweepPlan();

      plan.registerGeneratedTree({ paths: [join(claudeDir, "only-claude")] });

      expect(
        await plan.rejectClaimed({
          items: [join(cursorDir, "only-claude")],
          getPath: (path) => path,
        }),
      ).toEqual([]);
    });

    it("should keep an unclaimed candidate reached through a link", async () => {
      await ensureDir(join(claudeDir, "only-claude"));
      await ensureDir(join(claudeDir, "stale"));
      await ensureDir(join(testDir, "home", ".cursor"));
      await symlink(claudeDir, cursorDir);
      const plan = createOrphanSweepPlan();

      plan.registerGeneratedTree({ paths: [join(claudeDir, "only-claude")] });

      expect(
        await plan.rejectClaimed({
          items: [join(cursorDir, "stale")],
          getPath: (path) => path,
        }),
      ).toEqual([join(cursorDir, "stale")]);
    });

    it("should answer isGeneratedExactly for a file reached through a link", async () => {
      await ensureDir(join(claudeDir, "shared"));
      await ensureDir(join(testDir, "home", ".cursor"));
      await symlink(claudeDir, cursorDir);
      const plan = createOrphanSweepPlan();

      plan.registerGenerated({ paths: [join(claudeDir, "shared", "claude-only.md")] });

      expect(
        await plan.isGeneratedExactly({ path: join(cursorDir, "shared", "claude-only.md") }),
      ).toBe(true);
      expect(await plan.isGeneratedExactly({ path: join(cursorDir, "shared", "stale.md") })).toBe(
        false,
      );
    });

    it("should keep an orphan that is itself a link onto a claimed file", async () => {
      // The link is the user's own wiring of one tool's file into another's
      // directory; the sweep keeps it rather than unlinking it.
      await ensureDir(claudeDir);
      await ensureDir(cursorDir);
      await writeFile(join(claudeDir, "foo.md"), "foo");
      await symlink(join(claudeDir, "foo.md"), join(cursorDir, "foo.md"));
      const plan = createOrphanSweepPlan();

      plan.registerGenerated({ paths: [join(claudeDir, "foo.md")] });

      expect(
        await plan.rejectClaimed({ items: [join(cursorDir, "foo.md")], getPath: (path) => path }),
      ).toEqual([]);
    });

    it("should see a claim registered after the claims were first followed", async () => {
      await ensureDir(claudeDir);
      await ensureDir(join(testDir, "home", ".cursor"));
      await symlink(claudeDir, cursorDir);
      const plan = createOrphanSweepPlan();
      const candidate = join(cursorDir, "late.md");

      plan.registerGenerated({ paths: [join(claudeDir, "early.md")] });
      // Misses lexically, so this follows every claim registered so far.
      expect(await plan.rejectClaimed({ items: [candidate], getPath: (path) => path })).toEqual([
        candidate,
      ]);

      plan.registerGenerated({ paths: [join(claudeDir, "late.md")] });
      expect(await plan.rejectClaimed({ items: [candidate], getPath: (path) => path })).toEqual([]);
    });

    it("should see a tree claim registered after the claims were first followed", async () => {
      await ensureDir(join(claudeDir, "late"));
      await ensureDir(join(testDir, "home", ".cursor"));
      await symlink(claudeDir, cursorDir);
      const plan = createOrphanSweepPlan();
      const candidate = join(cursorDir, "late", "SKILL.md");

      expect(await plan.rejectClaimed({ items: [candidate], getPath: (path) => path })).toEqual([
        candidate,
      ]);

      plan.registerGeneratedTree({ paths: [join(claudeDir, "late")] });
      expect(await plan.rejectClaimed({ items: [candidate], getPath: (path) => path })).toEqual([]);
    });

    it("should keep and warn once about a candidate whose links form a cycle", async () => {
      const first = join(testDir, "first");
      const second = join(testDir, "second");
      await symlink(second, first);
      await symlink(first, second);
      const logger = createMockLogger();
      const plan = createOrphanSweepPlan({ logger });
      const candidate = join(first, "stale.md");

      expect(await plan.rejectClaimed({ items: [candidate], getPath: (path) => path })).toEqual([]);
      expect(await plan.isGeneratedExactly({ path: candidate })).toBe(true);

      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        `Refusing to sweep ${JSON.stringify(candidate)}: its symbolic links cannot be followed ` +
          `(a link cycle or an unreadable directory)`,
      );
    });
  });
});
