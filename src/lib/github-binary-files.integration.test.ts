import { readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { fileExists, removeDirectory, writeFileContent } from "../utils/file.js";
import { installApm } from "./apm/apm-install.js";
import { getApmLockPath } from "./apm/apm-lock.js";
import { getApmManifestPath } from "./apm/apm-manifest.js";
import { fetchFiles } from "./fetch.js";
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
const LICENSE = "MIT License\n".repeat(20);

type RemoteFile = { mode: string; content: Buffer };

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
function serveRepository(
  files: Record<string, RemoteFile>,
  options: { truncatedTree?: boolean } = {},
): void {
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
        truncated: options.truncatedTree === true,
        tree: options.truncatedTree
          ? []
          : Object.entries(files).map(([name, { mode }]) => ({ path: name, mode, type: "blob" })),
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
          : Response.json(entry(name, found.content.length));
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

    it("installs a skill holding a symlink to a file, without the symlink", async () => {
      serveRepository({
        LICENSE: file(LICENSE),
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/LICENSE": symlink("../../LICENSE"),
        "skills/demo/logo.png": file(PNG),
      });

      const result = await install();

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(1);
      expect(await readFile(curatedPath("demo", "logo.png"))).toEqual(PNG);
      expect(await fileExists(curatedPath("demo", "LICENSE"))).toBe(false);
      expect(warnings()).toContain('Skipping symlink "skills/demo/LICENSE".');
      // The hash git and npm give to the same skill.
      expect(await lockedIntegrity()).toBe(
        computeSkillIntegrity([
          { path: "SKILL.md", content: SKILL_MD },
          { path: "logo.png", content: PNG },
        ]),
      );
    });

    it("skips a symlink whose target is as long as its text", async () => {
      serveRepository({
        NOTICE: file("x".repeat("../../NOTICE".length)),
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/NOTICE": symlink("../../NOTICE"),
      });

      await install();

      expect(await fileExists(curatedPath("demo", "SKILL.md"))).toBe(true);
      expect(await fileExists(curatedPath("demo", "NOTICE"))).toBe(false);
    });

    it("recognizes a symlink the tree listing left out", async () => {
      serveRepository(
        {
          LICENSE: file(LICENSE),
          "skills/demo/SKILL.md": file(SKILL_MD),
          "skills/demo/LICENSE": symlink("../../LICENSE"),
        },
        { truncatedTree: true },
      );

      const result = await install();

      expect(result.failedSourceCount).toBe(0);
      expect(await fileExists(curatedPath("demo", "SKILL.md"))).toBe(true);
      expect(await fileExists(curatedPath("demo", "LICENSE"))).toBe(false);
    });

    it("does not install a skill whose only file is a symlink", async () => {
      serveRepository({
        "docs/SKILL.md": file(SKILL_MD),
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/linked/SKILL.md": symlink("../../docs/SKILL.md"),
      });

      const result = await install();

      expect(result.failedSourceCount).toBe(0);
      expect(result.fetchedSkillCount).toBe(1);
      expect(warnings()).toContain('Skipping skill "linked"');
      expect(await readFile(lockPath(), "utf8")).not.toContain("linked");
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
      expect(errors()).toContain("rulesync install --update");
      expect(errors()).not.toContain("tampered");
      expect(await fileExists(curatedPath("demo", path))).toBe(false);

      const updated = await install({ updateSources: true });

      expect(updated.failedSourceCount).toBe(0);
      expect(await lockedIntegrity()).toBe(integrity);
      expect((await install({ frozen: true })).failedSourceCount).toBe(0);
    });

    it("says that a lock holding the target of a symlink was written by an older version", async () => {
      serveRepository({
        LICENSE: file(LICENSE),
        "skills/demo/SKILL.md": file(SKILL_MD),
        "skills/demo/LICENSE": symlink("../../LICENSE"),
      });
      await install();
      await writeOldLock({ "SKILL.md": SKILL_MD, LICENSE });
      await removeDirectory(curatedPath());

      expect((await install({ frozen: true })).failedSourceCount).toBe(1);
      expect(errors()).toContain("was written by an older Rulesync");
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
      });

      await installGh({ projectRoot: testDir, sources, logger });

      const read = (name: string) => readFile(join(testDir, deployed(name)));
      expect(await read("logo.png")).toEqual(PNG);
      expect(await read("table.csv")).toEqual(BOM_TEXT);
      expect(await read("LICENSE")).toEqual(Buffer.from(LICENSE));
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
      ).rejects.toThrow(/older Rulesync.*'rulesync install --mode gh --update'/s);
    });
  });

  describe("rulesync install --mode apm", () => {
    it("installs files as bytes and tells an older lock from changed content", async () => {
      serveRepository({
        LICENSE: file(LICENSE),
        ".apm/skills/demo/SKILL.md": file(SKILL_MD),
        ".apm/skills/demo/LICENSE": symlink("../../../LICENSE"),
        ".apm/skills/demo/logo.png": file(PNG),
      });
      await writeFileContent(
        getApmManifestPath(testDir),
        "dependencies:\n  apm:\n    - owner/repo#v1\n",
      );

      await installApm({ projectRoot: testDir, logger });

      const read = (name: string) => readFile(join(testDir, ".github", "skills", "demo", name));
      expect(await read("logo.png")).toEqual(PNG);
      expect(await read("LICENSE")).toEqual(Buffer.from(LICENSE));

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
      ).rejects.toThrow(/older Rulesync.*'rulesync install --mode apm --update'/s);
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
      });

      await fetchFiles({
        logger,
        source: "owner/repo",
        options: { features: ["skills"] },
        outputRoot: testDir,
      });

      const path = (name: string) => join(testDir, ".rulesync", "skills", "demo", name);
      expect(await readFile(path("logo.png"))).toEqual(PNG);
      expect(await readFile(path("LICENSE"), "utf8")).toBe(LICENSE);
      if (process.platform !== "win32") {
        expect((await stat(path("run.sh"))).mode & 0o111).not.toBe(0);
      }
    });
  });
});
