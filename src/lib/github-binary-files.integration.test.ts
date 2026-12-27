import { readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../config/config-resolver.js";
import { MAX_FILE_SIZE } from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { fileExists, removeDirectory, writeFileContent } from "../utils/file.js";
import { installApm } from "./apm/apm-install.js";
import { getApmLockPath } from "./apm/apm-lock.js";
import { getApmManifestPath } from "./apm/apm-manifest.js";
import { fetchFiles } from "./fetch.js";
import { generate } from "./generate.js";
import { installGh } from "./gh/gh-install.js";
import { getGhLockPath } from "./gh/gh-lock.js";
import { computeInstallContentHash } from "./install-content-hash.js";
import { computeSkillIntegrity } from "./sources-lock.js";
import { resolveAndFetchSources } from "./sources.js";

const COMMIT = "a".repeat(40);
const SKILL_MD = "---\nname: demo\ndescription: Demo\n---\n# Demo\n";
/** The signature of a PNG file and the start of its first chunk: not UTF-8, and with NUL bytes. */
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0xff, 0xfe,
]);
const BOM_TEXT = Buffer.from("\uFEFFid,name\n");
const TOO_LARGE = Buffer.alloc(MAX_FILE_SIZE + 1, "x");
const LICENSE = "MIT License\n".repeat(20);

/** `lfsSize` is the size of the object `content` is a Git LFS pointer to. */
type RemoteFile = { mode: string; content: Buffer; lfsSize?: number };

const file = (content: string | Buffer, mode = "100644"): RemoteFile => ({
  mode,
  content: Buffer.from(content),
});
const symlink = (target: string): RemoteFile => ({ mode: "120000", content: Buffer.from(target) });

/**
 * Answer `fetch` like GitHub's API does for a repository with these files. A
 * symlink to a file of the repository is listed as a file with the length of
 * the link's text, and is described and downloaded as its target.
 */
function serveRepository(files: Record<string, RemoteFile>): void {
  const resolveFile = (path: string): RemoteFile | undefined => {
    const found = files[path];
    return found?.mode === "120000"
      ? files[posix.join(posix.dirname(path), found.content.toString())]
      : found;
  };
  const entry = (path: string, size: number) => ({
    name: posix.basename(path),
    path,
    sha: "b".repeat(40),
    size,
    type: "file",
    download_url: null,
  });
  const listDirectory = (path: string) => {
    const prefix = path === "" ? "" : `${path}/`;
    const names = new Set(
      Object.keys(files)
        .filter((name) => name.startsWith(prefix))
        .map((name) => name.slice(prefix.length).split("/")[0] ?? ""),
    );
    return [...names].map((name) => {
      const found = files[`${prefix}${name}`];
      return found
        ? entry(`${prefix}${name}`, found.content.length)
        : { ...entry(`${prefix}${name}`, 0), type: "dir" };
    });
  };
  const answer = (path: string, raw: boolean): Response => {
    if (path === "") return Response.json({ default_branch: "main", private: false });
    if (path.startsWith("commits/")) return Response.json({ sha: COMMIT });
    if (path.startsWith("compare/")) return Response.json({ status: "identical" });
    if (path.startsWith("git/ref/")) {
      return Response.json({ object: { type: "commit", sha: COMMIT } });
    }
    if (path.startsWith("git/trees/")) {
      return Response.json({
        truncated: false,
        tree: Object.entries(files).map(([name, { mode }]) => ({ path: name, mode, type: "blob" })),
      });
    }
    if (path === "contents" || path.startsWith("contents/")) {
      const name = path.slice("contents/".length);
      const found = resolveFile(name);
      if (found) {
        return raw
          ? new Response(new Uint8Array(found.content), {
              headers: { "content-type": "application/vnd.github.v3.raw; charset=utf-8" },
            })
          : Response.json(entry(name, found.lfsSize ?? found.content.length));
      }
      const listed = listDirectory(name);
      if (listed.length > 0) return Response.json(listed);
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input));
    return answer(
      decodeURIComponent(pathname.replace(/^\/repos\/[^/]+\/[^/]+\/?/, "")),
      new Headers(init?.headers).get("accept")?.endsWith(".raw") === true,
    );
  });
}

/** A file as versions that read every file with `Response.text()` got it. */
const asOldText = (content: Buffer): string => new TextDecoder().decode(content);

describe("files of a GitHub repository that are not plain text", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    // What a failed request prints about itself.
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.stubEnv("GITHUB_TOKEN", "");
    logger = createMockLogger();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await cleanup();
  });

  const warnings = (): string => logger.warn.mock.calls.flat().join("\n");
  const errors = (): string => logger.error.mock.calls.flat().join("\n");

  describe("rulesync install", () => {
    const curatedPath = (...names: string[]) =>
      join(testDir, ".rulesync", "skills", ".curated", ...names);
    const lockPath = () => join(testDir, "rulesync.lock");
    const install = (options: { frozen?: boolean; updateSources?: boolean } = {}) =>
      resolveAndFetchSources({
        logger,
        sources: [{ source: "owner/repo" }],
        projectRoot: testDir,
        options,
      });
    const lockedIntegrity = async (): Promise<string> =>
      JSON.parse(await readFile(lockPath(), "utf8")).sources["owner/repo"].skills.demo.integrity;
    const writeOldLock = async (files: Record<string, string>): Promise<string> => {
      const integrity = computeSkillIntegrity(
        Object.entries(files).map(([path, content]) => ({ path, content })),
      );
      const lock = await readFile(lockPath(), "utf8");
      await writeFileContent(lockPath(), lock.replace(await lockedIntegrity(), integrity));
      return integrity;
    };

    it.each<{ name: string; others: Record<string, RemoteFile> }>([
      { name: "with other files", others: { "skills/demo/logo.png": file(PNG) } },
      { name: "alone", others: {} },
    ])("installs a symlinked SKILL.md $name, for generate to use", async ({ others }) => {
      serveRepository({
        "docs/demo.md": file(SKILL_MD),
        "skills/demo/SKILL.md": symlink("../../docs/demo.md"),
        ...others,
      });

      const result = await install();

      expect(result.failedSourceCount).toBe(0);
      expect(await readFile(curatedPath("demo", "SKILL.md"), "utf8")).toBe(SKILL_MD);

      const config = await ConfigResolver.resolve({
        targets: ["claudecode"],
        features: ["skills"],
      });
      await generate({ config, logger });

      const generated = join(testDir, ".claude", "skills", "demo");
      expect(await readFile(join(generated, "SKILL.md"), "utf8")).toContain("# Demo");
      expect(await fileExists(join(generated, "logo.png"))).toBe("skills/demo/logo.png" in others);
    });

    it("installs the target of a symlink, with the hash older versions gave it", async () => {
      serveRepository({
        LICENSE: file(LICENSE),
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/LICENSE": symlink("../../LICENSE"),
      });

      await install();

      expect(await readFile(curatedPath("demo", "LICENSE"), "utf8")).toBe(LICENSE);
      expect(await lockedIntegrity()).toBe(
        computeSkillIntegrity([
          { path: "SKILL.md", content: SKILL_MD },
          { path: "LICENSE", content: LICENSE },
        ]),
      );
    });

    it("installs the pointer for a symlink to a Git LFS file", async () => {
      const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 19577\n";
      serveRepository({
        "logo.png": { ...file(pointer), lfsSize: 19577 },
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/logo.png": symlink("../../logo.png"),
      });

      expect((await install()).failedSourceCount).toBe(0);
      expect(await readFile(curatedPath("demo", "logo.png"), "utf8")).toBe(pointer);
    });

    it("skips a symlink to a file over the size limit", async () => {
      serveRepository({
        "video.mp4": file(TOO_LARGE),
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/video.mp4": symlink("../../video.mp4"),
      });

      expect((await install()).failedSourceCount).toBe(0);
      expect(await fileExists(curatedPath("demo", "SKILL.md"))).toBe(true);
      expect(await fileExists(curatedPath("demo", "video.mp4"))).toBe(false);
      expect(warnings()).toContain('Skipping file "skills/demo/video.mp4"');
    });

    it.each([
      { name: "a symlink to a file", skillMd: symlink("../../big.md") },
      { name: "a file", skillMd: file(TOO_LARGE) },
    ])("refuses a skill whose SKILL.md is $name over the size limit", async ({ skillMd }) => {
      serveRepository({
        "big.md": file(TOO_LARGE),
        "skills/demo/SKILL.md": skillMd,
        "skills/demo/logo.png": file(PNG),
      });

      expect((await install()).failedSourceCount).toBe(1);
      expect(errors()).toContain('Cannot install the skill of "skills/demo/SKILL.md"');
      expect(await fileExists(curatedPath("demo", "logo.png"))).toBe(false);
    });

    it("does not touch the lockfile when a file only looks damaged", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
      serveRepository({
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/odd.bin": file("\0\uFFFD"),
      });
      await install();
      const lock = await readFile(lockPath(), "utf8");
      expect(lock).toContain("2026-01-01");
      vi.setSystemTime(new Date("2026-02-01T00:00:00Z"));

      const result = await install();

      expect(result.fetchedSkillCount).toBe(1);
      expect(await readFile(lockPath(), "utf8")).toBe(lock);
      // An update records when it resolved the source.
      await install({ updateSources: true });
      expect(await readFile(lockPath(), "utf8")).toContain("2026-02-01");
    });

    it.each([
      { name: "a binary file", path: "logo.png", content: PNG },
      { name: "a byte order mark", path: "table.csv", content: BOM_TEXT },
    ])("says that a lock for $name was written by an older version", async ({ path, content }) => {
      serveRepository({
        "skills/demo/SKILL.md": file(SKILL_MD),
        [`skills/demo/${path}`]: file(content),
      });
      await install();
      const integrity = await lockedIntegrity();
      const oldIntegrity = await writeOldLock({ "SKILL.md": SKILL_MD, [path]: asOldText(content) });
      expect(oldIntegrity).not.toBe(integrity);
      await removeDirectory(curatedPath());

      const frozen = await install({ frozen: true });

      expect(frozen.failedSourceCount).toBe(1);
      expect(errors()).toContain("was written by an older Rulesync");
      expect(errors()).toContain(
        "remove .rulesync/skills/.curated/ and run 'rulesync install'; to move to the latest revision, run 'rulesync install --update'",
      );
      expect(errors()).not.toContain("tampered");
      expect(await fileExists(curatedPath("demo", path))).toBe(false);

      // What the message says, at the locked commit.
      const refreshed = await install();

      expect(refreshed.failedSourceCount).toBe(0);
      expect(await lockedIntegrity()).toBe(integrity);
      expect((await install({ frozen: true })).failedSourceCount).toBe(0);
    });

    it("still reports changed content as such", async () => {
      serveRepository({
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/logo.png": file(PNG),
      });
      await install();
      await writeOldLock({ "SKILL.md": SKILL_MD, "logo.png": "something else" });
      await removeDirectory(curatedPath());

      expect((await install({ frozen: true })).failedSourceCount).toBe(1);
      expect(errors()).toContain("Content may have been tampered with");
    });

    it("replaces a damaged copy that an older version locked", async () => {
      serveRepository({
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/logo.png": file(PNG),
      });
      await install();
      const integrity = await lockedIntegrity();
      await writeOldLock({ "SKILL.md": SKILL_MD, "logo.png": asOldText(PNG) });
      await writeFileContent(curatedPath("demo", "logo.png"), asOldText(PNG));

      const result = await install();

      expect(result.failedSourceCount).toBe(0);
      expect(await readFile(curatedPath("demo", "logo.png"))).toEqual(PNG);
      expect(await lockedIntegrity()).toBe(integrity);
      expect(warnings()).toContain("Its hash is refreshed.");
    });
  });

  describe("rulesync install --mode gh", () => {
    const sources = [{ source: "owner/repo", agent: "claude-code" as const, ref: "v1" }];
    const deployed = (name: string) => `.claude/skills/demo/${name}`;

    it("installs files as bytes and tells an older lock from changed content", async () => {
      serveRepository({
        LICENSE: file(LICENSE),
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/LICENSE": symlink("../../LICENSE"),
        "skills/demo/logo.png": file(PNG),
        "skills/demo/table.csv": file(BOM_TEXT),
        "video.mp4": file(TOO_LARGE),
        "skills/demo/video.mp4": symlink("../../video.mp4"),
      });

      await installGh({ projectRoot: testDir, sources, logger });

      const read = (name: string) => readFile(join(testDir, deployed(name)));
      expect(await read("logo.png")).toEqual(PNG);
      expect(await read("table.csv")).toEqual(BOM_TEXT);
      expect(await read("LICENSE")).toEqual(Buffer.from(LICENSE));
      expect(await fileExists(join(testDir, deployed("video.mp4")))).toBe(false);
      expect(warnings()).toContain('Skipping "skills/demo/video.mp4"');
      expect((await read("SKILL.md")).toString()).toContain("repository: owner/repo");
      await installGh({ projectRoot: testDir, sources, logger, options: { frozen: true } });

      const oldHash = computeInstallContentHash(
        await Promise.all(
          ["LICENSE", "SKILL.md", "logo.png", "table.csv"].map(async (name) => ({
            path: deployed(name),
            content: asOldText(await read(name)),
          })),
        ),
      );
      const lock = await readFile(getGhLockPath(testDir), "utf8");
      await writeFileContent(getGhLockPath(testDir), lock.replace(/sha256:[0-9a-f]{64}/, oldHash));

      await expect(
        installGh({ projectRoot: testDir, sources, logger, options: { frozen: true } }),
      ).rejects.toThrow(/older Rulesync.*Run 'rulesync install --mode gh' to refresh it/s);
      await installGh({ projectRoot: testDir, sources, logger });
      expect(await readFile(getGhLockPath(testDir), "utf8")).toContain(
        /sha256:[0-9a-f]{64}/.exec(lock)?.[0],
      );
    });
  });

  describe("rulesync install --mode apm", () => {
    it("installs files as bytes and tells an older lock from changed content", async () => {
      serveRepository({
        LICENSE: file(LICENSE),
        ".apm/skills/demo/SKILL.md": file(SKILL_MD),
        ".apm/skills/demo/LICENSE": symlink("../../../LICENSE"),
        ".apm/skills/demo/logo.png": file(PNG),
        "video.mp4": file(TOO_LARGE),
        ".apm/skills/demo/video.mp4": symlink("../../../video.mp4"),
      });
      await writeFileContent(
        getApmManifestPath(testDir),
        "dependencies:\n  apm:\n    - owner/repo#v1\n",
      );

      await installApm({ projectRoot: testDir, logger });

      const read = (name: string) => readFile(join(testDir, ".github", "skills", "demo", name));
      expect(await read("logo.png")).toEqual(PNG);
      expect(await read("LICENSE")).toEqual(Buffer.from(LICENSE));
      expect(warnings()).toContain('Skipping ".apm/skills/demo/video.mp4"');

      const oldHash = computeInstallContentHash(
        await Promise.all(
          ["LICENSE", "SKILL.md", "logo.png"].map(async (name) => ({
            path: `.github/skills/demo/${name}`,
            content: asOldText(await read(name)),
          })),
        ),
      );
      const lock = await readFile(getApmLockPath(testDir), "utf8");
      await writeFileContent(getApmLockPath(testDir), lock.replace(/sha256:[0-9a-f]{64}/, oldHash));

      await expect(
        installApm({ projectRoot: testDir, logger, options: { frozen: true } }),
      ).rejects.toThrow(/older Rulesync.*Run 'rulesync install --mode apm' to refresh it/s);
      await installApm({ projectRoot: testDir, logger });
      expect(await readFile(getApmLockPath(testDir), "utf8")).toContain(
        /sha256:[0-9a-f]{64}/.exec(lock)?.[0],
      );
    });

    it("refuses a skill whose SKILL.md is a symlink to a file over the size limit", async () => {
      serveRepository({
        "big.md": file(TOO_LARGE),
        ".apm/skills/demo/SKILL.md": symlink("../../../big.md"),
      });
      await writeFileContent(
        getApmManifestPath(testDir),
        "dependencies:\n  apm:\n    - owner/repo#v1\n",
      );

      await installApm({ projectRoot: testDir, logger }).catch(() => undefined);

      expect(errors()).toContain('Cannot install the skill of ".apm/skills/demo/SKILL.md"');
    });
  });

  describe("rulesync fetch", () => {
    it("writes the files beside a SKILL.md as bytes", async () => {
      serveRepository({
        LICENSE: file(LICENSE),
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/LICENSE": symlink("../../LICENSE"),
        "skills/demo/logo.png": file(PNG),
        "skills/demo/run.sh": file("#!/bin/sh\n", "100755"),
        "video.mp4": file(TOO_LARGE),
        "skills/demo/video.mp4": symlink("../../video.mp4"),
      });

      const summary = await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["skills"] },
        outputRoot: testDir,
      });

      const path = (name: string) => join(testDir, ".rulesync", "skills", "demo", name);
      expect(await readFile(path("logo.png"))).toEqual(PNG);
      expect(await readFile(path("LICENSE"), "utf8")).toBe(LICENSE);
      expect(await fileExists(path("video.mp4"))).toBe(false);
      expect(warnings()).toContain('Skipping file "skills/demo/video.mp4"');
      expect(summary.files).toHaveLength(4);
      if (process.platform !== "win32") {
        expect((await stat(path("run.sh"))).mode & 0o111).not.toBe(0);
      }
    });
  });
});
