import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { tsImport } from "tsx/esm/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { PermissionsConfig } from "../../types/permissions.js";
import { createPiPermissionsExtensionFile } from "./pi-permissions-extension.js";

type Permission = PermissionsConfig["permission"];
type Handler = (event: unknown, ctx: { cwd: string }) => Promise<any>;
type Guard = {
  /** The refusal of a call, or `undefined` when it may run. */
  call: (toolName: string, input: unknown) => Promise<string | undefined>;
  /** What the result handler returns, or `undefined` for a result left as it is. */
  grepResult: (
    text: string,
    options?: { input?: Record<string, unknown>; details?: unknown; isError?: boolean },
  ) => Promise<any>;
  events: string[];
};

describe("pi permissions extension", () => {
  let root: string;
  let testDir: string;
  let cleanup: () => Promise<void>;
  let count = 0;

  beforeEach(async () => {
    ({ testDir: root, cleanup } = await setupTestDirectory());
    testDir = join(root, "project");
    await mkdir(testDir);
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  /** Write the generated extension out and load it as Pi does. */
  async function load(permission: Permission, cwd = testDir): Promise<Guard> {
    const file = createPiPermissionsExtensionFile({
      outputRoot: root,
      config: { permission },
      global: false,
    });
    count += 1;
    const path = join(root, `extension-${count}`, "rulesync-permissions.ts");
    await mkdir(dirname(path));
    await writeFile(path, file.getFileContent());
    const mod = await tsImport(pathToFileURL(path).href, import.meta.url);
    const handlers = new Map<string, Handler>();
    mod.default({ on: (event: string, handler: Handler) => handlers.set(event, handler) });
    return {
      events: [...handlers.keys()],
      call: async (toolName, input) => {
        const result = await handlers.get("tool_call")?.({ toolName, input }, { cwd });
        if (result === undefined) return undefined;
        expect(result.block).toBe(true);
        return result.reason;
      },
      grepResult: async (text, { input = { pattern: "x" }, details, isError = false } = {}) =>
        handlers.get("tool_result")?.(
          { toolName: "grep", input, content: [{ type: "text", text }], details, isError },
          { cwd },
        ),
    };
  }

  async function put(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "x");
  }

  /** Write a file of the project that holds these texts at these line numbers. */
  async function putLines(file: string, texts: Record<number, string>): Promise<void> {
    const lines: string[] = [];
    for (const [number, text] of Object.entries(texts)) lines[Number(number) - 1] = text;
    const path = join(testDir, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Array.from(lines, (line) => line ?? "").join("\n"));
  }

  describe("path rules", () => {
    it("should deny a bare name at any depth however the path is written", async () => {
      const guard = await load({ read: { ".env": "deny" } });
      for (const path of [
        ".env",
        "./.env",
        "@.env",
        "packages/app/.env",
        "src/../.env",
        join(testDir, ".env"),
        `${testDir}//src/..//.env`,
        pathToFileURL(join(testDir, ".env")).href,
        `file://${testDir}/%2E%65nv`,
        "~/.env",
        "/somewhere/else/.env",
      ]) {
        expect(await guard.call("read", { path }), path).toContain('read: ".env"');
      }
      expect(await guard.call("read", { path: ".env.example" })).toBeUndefined();
      expect(await guard.call("read", { path: "src/env.ts" })).toBeUndefined();
    });

    it.each([
      ["read", { read: { "secrets/**": "deny" } }, ["read", "grep", "find", "ls"]],
      ["edit", { edit: { "secrets/**": "deny" } }, ["edit", "write"]],
      ["write", { write: { "secrets/**": "deny" } }, ["edit", "write"]],
      ["glob", { glob: { "secrets/**": "deny" } }, ["find", "ls"]],
      ["*", { "*": { "secrets/**": "deny" } }, ["read", "grep", "find", "ls", "edit", "write"]],
    ] satisfies [string, Permission, string[]][])(
      "should apply a %s path rule to the matching file tools only",
      async (_category, permission, denied) => {
        const guard = await load(permission);
        for (const tool of ["read", "grep", "find", "ls", "edit", "write"]) {
          const reason = await guard.call(tool, { path: "secrets/a.txt" });
          expect(reason === undefined, tool).toBe(!denied.includes(tool));
          expect(await guard.call(tool, { path: "src/a.txt" })).toBeUndefined();
        }
      },
    );

    it("should read each anchor of a pattern", async () => {
      const guard = await load({
        read: {
          "~/.ssh/**": "deny",
          "/build": "deny",
          "//opt/keys": "deny",
          "../shared/*.key": "deny",
          "./only-here.txt": "deny",
          "config/**/private/[a-c]?.{pem,key}": "deny",
          "app/[id].ts": "deny",
          "**/deep/x.txt": "deny",
        },
      });
      for (const path of [
        "~/.ssh/id_rsa",
        join(homedir(), ".ssh", "id_rsa"),
        "~/.ssh",
        "build/out.js",
        "/build/out.js",
        "/opt/keys/a",
        "../shared/x.key",
        join(root, "shared", "x.key"),
        "only-here.txt",
        "config/private/a1.pem",
        "config/x/y/private/c1.key",
        "app/[id].ts",
        "app/i.ts",
        "/other/deep/x.txt",
      ]) {
        expect(await guard.call("read", { path }), path).toBeDefined();
      }
      for (const path of [
        "~/ssh/id_rsa",
        "sub/build/out.js",
        "opt/keys/a",
        "shared/x.key",
        "sub/only-here.txt",
        "config/private/d1.pem",
        "config/private/a1.txt",
        "app/x.ts",
      ]) {
        expect(await guard.call("read", { path }), path).toBeUndefined();
      }
    });

    it("should follow symbolic links in the path, the pattern and the working directory", async () => {
      await put(join(testDir, "secrets", "key"));
      await put(join(root, "vault", "key"));
      await symlink(join(testDir, "secrets"), join(testDir, "innocent"));
      await symlink("secrets/key", join(testDir, "notes.txt"));
      await symlink(join(root, "vault"), join(testDir, "linked"));
      await symlink(".env", join(testDir, "dangling"));
      await symlink("real.conf", join(testDir, "local.conf"));
      await symlink(testDir, join(root, "alias"));
      const permission: Permission = {
        "*": { "secrets/**": "deny", "linked/**": "deny", ".env": "deny", "local.conf": "deny" },
      };
      const guard = await load(permission);
      for (const path of [
        "innocent/key",
        "innocent/not-there-yet",
        "notes.txt",
        "dangling",
        "real.conf",
        join(root, "vault", "key"),
        join(root, "alias", "secrets", "key"),
      ]) {
        expect(await guard.call("write", { path }), path).toBeDefined();
      }
      const aliased = await load(permission, join(root, "alias"));
      expect(await aliased.call("read", { path: "secrets/key" })).toBeDefined();
      expect(
        await aliased.call("read", { path: join(await realpath(testDir), "secrets", "key") }),
      ).toBeDefined();
      expect(await aliased.call("read", { path: "src/key" })).toBeUndefined();
    });

    it("should compare the spellings Pi tries for a missing file", async () => {
      const guard = await load({ read: { "caf\u00e9 l'eau.txt": "deny" } });
      expect(await guard.call("read", { path: "cafe\u0301\u202fl\u2019eau.txt" })).toBeDefined();
    });

    it("should ignore the case of names where the file system does", async () => {
      const rules: Permission = { read: { ".env": "deny" }, bash: { "rm *": "deny" } };
      vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
      const mac = await load(rules);
      expect(await mac.call("read", { path: ".ENV" })).toBeDefined();
      expect(await mac.call("bash", { command: "RM x" })).toBeDefined();
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      const linux = await load(rules);
      expect(await linux.call("read", { path: ".ENV" })).toBeUndefined();
      expect(await linux.call("bash", { command: "RM x" })).toBeUndefined();
    });

    it("should default the search tools to the working directory", async () => {
      const guard = await load({ read: { "/": "deny" } });
      expect(await guard.call("ls", {})).toBeDefined();
      expect(await guard.call("grep", { pattern: "x", path: "" })).toBeDefined();
      const other = await load({ read: { ".env": "deny" } });
      expect(await other.call("ls", {})).toBeUndefined();
    });

    it("should read a floating pattern below the working directory only", async () => {
      const cwd = join(root, "work", "app");
      await mkdir(join(cwd, "src"), { recursive: true });
      await symlink(cwd, join(root, "alias"));
      const guard = await load({ read: { work: "deny", "**/app": "deny" } }, cwd);
      for (const path of ["src/a.ts", ".", join(cwd, "a.ts")]) {
        expect(await guard.call("read", { path }), path).toBeUndefined();
      }
      for (const path of ["work/a.ts", "src/app/a.ts", "../b.ts", "/x/work/a.ts"]) {
        expect(await guard.call("read", { path }), path).toBeDefined();
      }
      const aliased = await load({ read: { work: "deny" } }, join(root, "alias"));
      expect(await aliased.call("read", { path: "src/a.ts" })).toBeUndefined();
      expect(await aliased.call("read", { path: join(cwd, "src/a.ts") })).toBeUndefined();
    });

    it("should deny a file named through a parent of the working directory", async () => {
      const cwd = join(testDir, "p", "secrets");
      await mkdir(cwd, { recursive: true });
      const guard = await load({ read: { "**/secrets/id": "deny" } }, cwd);
      for (const path of ["id", "../secrets/id", join(cwd, "id"), "id/x", "../../q/secrets/id"]) {
        expect(await guard.call("read", { path }), path).toBeDefined();
      }
      for (const path of ["other", "sub/id", "."]) {
        expect(await guard.call("read", { path }), path).toBeUndefined();
      }
      // A pattern for the contents of a directory means them wherever Pi starts.
      const contents = await load({ read: { "**/secrets/**": "deny" } }, cwd);
      expect(await contents.call("read", { path: "other" })).toBeDefined();
      expect(await contents.call("ls", {})).toBeDefined();
    });

    describe("grep results", () => {
      const permission: Permission = { read: { ".env": "deny", "secrets/**": "deny" } };

      beforeEach(async () => {
        for (const file of [".env", "app/.env", "secrets/k", "src/a.ts", "src/.env", "b.ts"]) {
          await put(join(testDir, file));
        }
      });

      it("should leave lines of denied files out without saying so", async () => {
        const guard = await load(permission);
        await putLines("src/a.ts", { 3: "KEY", 4: "see .env:1: x" });
        await putLines("b.ts", { 1: "KEY" });
        const kept = "src/a.ts:3: KEY\nsrc/a.ts-4- see .env:1: x\nb.ts:1: KEY";
        const denied = ".env:1: KEY=1\napp/.env-2- B=2\nsecrets/k:12: KEY\n";
        const details = { matchLimitReached: 3, truncation: { content: denied + kept, x: 1 } };
        const result = await guard.grepResult(`${denied}${kept}\n\n[notice]`, { details });
        expect(result.content[0].text).toBe(`${kept}\n\n[notice]`);
        expect(result.details).toEqual({
          matchLimitReached: 3,
          truncation: { content: kept, x: 1 },
        });
        expect(await guard.grepResult(kept, { details })).toBeUndefined();
        expect(await guard.grepResult("No matches found")).toBeUndefined();
      });

      it("should look like a search without a match when nothing is left", async () => {
        const guard = await load(permission);
        const result = await guard.grepResult(".env:1: KEY=1\n\n[1 matches limit reached]", {
          input: { pattern: "K", path: "src" },
          details: { truncation: { content: ".env:1: KEY=1" }, matchLimitReached: 1 },
        });
        expect(result).toEqual({
          content: [{ type: "text", text: "No matches found" }],
          details: {},
        });
      });

      it("should judge a line with long text by its file", async () => {
        const guard = await load(permission);
        const text = `${"x".repeat(300)}:4: \0 y:5: z`;
        await putLines("src/a.ts", { 3: text });
        const line = `src/a.ts:3: ${text}`;
        expect(await guard.grepResult(line)).toBeUndefined();
        const result = await guard.grepResult(`${line}\n.env:3: ${"x".repeat(300)}:4: y`);
        expect(result.content[0].text).toBe(line);
      });

      it("should not judge a line by a file its text names", async () => {
        const guard = await load(permission);
        await putLines("b.ts", { 5: "see app/.env:1: KEY" });
        const line = "b.ts:5: see app/.env:1: KEY";
        expect(await guard.grepResult(line)).toBeUndefined();
        // Both names exist now, so either could be the file.
        await put(join(testDir, "b.ts:5: see app", ".env"));
        expect((await guard.grepResult(line)).content[0].text).toBe("No matches found");
      });

      it("should drop a line that may be of a denied file deleted since the search", async () => {
        const guard = await load(permission);
        await put(join(testDir, "x:1: y.ts"));
        const other = "src/a.ts:1: x";
        for (const line of [
          "b.ts:1: see app/.env:7: KEY=1",
          "b.ts-1- x/.env-7- KEY=1",
          "b.ts:9: /.env:7: KEY=1",
          `b.ts:1: ${"1:2: ".repeat(17)}/.env:7: KEY=1`,
          // The deleted file has the shorter name.
          "x:1: y.ts:1: KEY=1",
        ]) {
          const result = await guard.grepResult(`${line}\n${other}`);
          expect(result.content[0].text, line).toBe(other);
        }
      });

      it("should drop a line of a denied file whose directory .. is gone since the search", async () => {
        const guard = await load({ read: { "..data/**": "deny" } });
        // Pi printed "..data/b.ts" as "b.ts", which is there as well.
        await putLines("src/a.ts", { 1: "c" });
        const text = "b.ts:1: KEY=1\nsrc/a.ts:1: c";
        expect((await guard.grepResult(text)).content[0].text).toBe("src/a.ts:1: c");
      });

      it("should drop a line that is in none of the files its names stand for", async () => {
        const guard = await load(permission);
        await put(join(testDir, "b.ts:1: c.ts"));
        const line = "b.ts:1: c.ts:1: x";
        expect(await guard.grepResult(line)).toBeUndefined();
        expect((await guard.grepResult(`${line}y`)).content[0].text).toBe("No matches found");
      });

      it("should read a file in UTF-16 with a byte order mark", async () => {
        const guard = await load(permission);
        const bytes = Buffer.from("\uFEFFa\r\né:1: 😀 KEY\r\n", "utf16le");
        for (const content of [bytes, Buffer.from(bytes).swap16()]) {
          await writeFile(join(testDir, "b.ts"), content);
          expect(await guard.grepResult("b.ts:2: é:1: 😀 KEY")).toBeUndefined();
          expect(await guard.grepResult("b.ts:1: a")).toBeUndefined();
          expect((await guard.grepResult("b.ts:2: KEY")).content[0].text).toBe("No matches found");
        }
      });

      it("should read damaged UTF-16 as ripgrep prints it", async () => {
        // Checked against ripgrep 14.1.1.
        const guard = await load(permission);
        for (const [text, odd, printed] of [
          ["KEY\uD800 a\n", false, "KEY\uFFFD a"],
          ["KEY\uDC00", false, "KEY\uFFFD"],
          ["KEY", true, "KEY\uFFFD"],
          ["KEY\uD800", true, "KEY\uFFFD"],
          ["KEY\uDC00", true, "KEY\uFFFD\uFFFD"],
        ] as const) {
          const bytes = Buffer.from(`\uFEFF${text}`, "utf16le");
          for (const content of [bytes, Buffer.from(bytes).swap16()]) {
            await writeFile(
              join(testDir, "b.ts"),
              odd ? Buffer.concat([content, Buffer.from("A")]) : content,
            );
            expect(await guard.grepResult(`b.ts:1: ${printed}`), printed).toBeUndefined();
            expect((await guard.grepResult(`b.ts:1: ${printed}x`)).content[0].text).toBe(
              "No matches found",
            );
          }
        }
      });

      it.skipIf(process.platform === "win32")(
        "should drop a line of a denied file with a backslash deleted since the search",
        async () => {
          const guard = await load({ read: { "**/*secret*": "deny" } });
          // Pi printed "src\\a.ts", a link to a denied file, as "src/a.ts".
          const text = "src/a.ts:1: KEY=1\nb.ts:1: x";
          expect((await guard.grepResult(text)).content[0].text).toBe("b.ts:1: x");
        },
      );

      it("should cut a line where Pi does when it holds carriage returns", async () => {
        const guard = await load(permission);
        const long = `a\rb\rc\r${"x".repeat(600)}`;
        await putLines("b.ts", { 1: long, 2: long.replace("c", "d") });
        const printed = `${long.slice(0, 500)}... [truncated]`;
        expect(await guard.grepResult(`b.ts:1: ${printed}`)).toBeUndefined();
        const other = await guard.grepResult(`b.ts:2: ${printed}`);
        expect(other.content[0].text).toBe("No matches found");
      });

      it("should read a file once, and no further than its last line in the result", async () => {
        const guard = await load(permission);
        const filler = "y".repeat(1023);
        await writeFile(join(testDir, "b.ts"), `one\ntwo\n${`${filler}\n`.repeat(4096)}end`);
        const readSync = vi.spyOn(fs, "readSync");
        syncBuiltinESMExports();
        const readBytes = () =>
          readSync.mock.results.reduce((sum, { value }) => sum + Number(value), 0);
        try {
          const early = "b.ts:1: one\nb.ts:2: two";
          const details = { truncation: { content: early } };
          expect(await guard.grepResult(early, { details })).toBeUndefined();
          expect(readBytes()).toBeGreaterThan(0);
          expect(readBytes()).toBeLessThanOrEqual(64 * 1024);
          readSync.mockClear();
          const all = `${early}\nb.ts:3: ${filler.slice(0, 500)}... [truncated]\nb.ts:4099: end`;
          expect(await guard.grepResult(all)).toBeUndefined();
          expect(readBytes()).toBe(8 + 4 * 1024 * 1024 + 3);
        } finally {
          readSync.mockRestore();
          syncBuiltinESMExports();
        }
      });

      it("should keep only lines with one mark when a result needs too much read", async () => {
        const guard = await load(permission);
        const filler = `${"y".repeat(1023)}\n`.repeat(17 * 1024);
        const files = ["b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
        for (const file of files) await writeFile(join(testDir, file), `${filler}a:1: b\nend`);
        await writeFile(join(testDir, "z.ts"), "a:1: b\nend");
        const readSync = vi.spyOn(fs, "readSync");
        syncBuiltinESMExports();
        try {
          const kept = files.map((file) => `${file}:17410: end`);
          const left = files.map((file) => `${file}:17409: a:1: b`);
          // Nothing is left to read of the last file.
          const last = ["z.ts:2: end", "z.ts:1: a:1: b"];
          const result = await guard.grepResult([...kept, ...left, ...last].join("\n"));
          expect(result.content[0].text).toBe([...kept, last[0]].join("\n"));
          const bytes = readSync.mock.results.reduce((sum, { value }) => sum + Number(value), 0);
          expect(bytes).toBe(64 * 1024 * 1024);
        } finally {
          readSync.mockRestore();
          syncBuiltinESMExports();
        }
      });

      it("should know a line of a file as Pi prints it", async () => {
        const guard = await load(permission);
        const long = `:4: ${"é".repeat(495)}😀 and more`;
        await putLines("b.ts", { 1: "\uFEFFa:1: b\r", 2: long, 3: `${long.slice(0, 480)}!` });
        const cut = `${long.slice(0, 499)}... [truncated]`;
        for (const line of ["b.ts:1: a:1: b", `b.ts:2: ${cut}`]) {
          expect(await guard.grepResult(line), line).toBeUndefined();
        }
        for (const line of [`b.ts:3: ${cut}`, "b.ts:2: :4: é... [truncated]"]) {
          expect((await guard.grepResult(line)).content[0].text).toBe("No matches found");
        }
      });

      it("should judge a line with more marks than it looks up by its first name", async () => {
        const guard = await load(permission);
        const marks = "1:2: ".repeat(17);
        await putLines("b.ts", { 1: marks });
        await putLines("src/a.ts", { 3: marks, 4: `${marks}a/b` });
        const kept = [`b.ts:1: ${marks}`, `src/a.ts:3: ${marks}`, `src/a.ts-4- ${marks}a/b`];
        for (const line of kept) expect(await guard.grepResult(line), line).toBeUndefined();
        const denied = [`.env:1: ${marks}`, `src/.env:1: ${marks}`, `gone.ts:1: ${marks}`];
        const result = await guard.grepResult([...denied, ...kept].join("\n"));
        expect(result.content[0].text).toBe(kept.join("\n"));
      });

      it.skipIf(process.platform === "win32")(
        "should drop a line with many marks when a longer name could be its file",
        async () => {
          const guard = await load(permission);
          const marks = "1:2: ".repeat(17);
          // Each denied file is named after an allowed one and as many marks.
          for (const [allowed, file] of [
            ["b.ts", `b.ts:1: ${marks}/.env`],
            ["src/a.ts", `src/a.ts:1: ${marks}x/deep/.env`],
          ] as const) {
            const line = `${file}:7: KEY`;
            await putLines(allowed, { 1: line.slice(`${allowed}:1: `.length) });
            expect(await guard.grepResult(line), line).toBeUndefined();
            await put(join(testDir, file));
            await putLines(allowed, { 2: "x" });
            const result = await guard.grepResult(`${line}\n${allowed}:2: x`);
            expect(result.content[0].text, line).toBe(`${allowed}:2: x`);
          }
        },
      );

      it.skipIf(process.platform === "win32")(
        "should drop a line that may name a denied file with a backslash",
        async () => {
          const guard = await load({ read: { "**/*secret*": "deny" } });
          await put(join(testDir, "dir", "x"));
          await put(join(testDir, "dir", "sub", "x"));
          const lines = ["", "1:2: ".repeat(17)].flatMap((marks) => [
            `dir/x:1: secret:1: ${marks}KEY`,
            `dir/sub/x-1- secret:1: ${marks}KEY`,
          ]);
          const hold = (line: string) =>
            putLines(line.slice(0, line.indexOf("x") + 1), {
              1: line.slice(line.indexOf("secret")),
            });
          const other = "src/a.ts:1: dir/x:1: secret";
          await putLines("src/a.ts", { 1: "dir/x:1: secret" });
          expect(await guard.grepResult(other)).toBeUndefined();
          for (const line of lines) {
            await hold(line);
            expect(await guard.grepResult(line), line).toBeUndefined();
          }
          await put(join(testDir, "dir\\x:1: secret"));
          await put(join(testDir, "dir", "sub\\x-1- secret"));
          for (const line of lines) {
            await hold(line);
            const result = await guard.grepResult(`${line}\n${other}`);
            expect(result.content[0].text, line).toBe(other);
          }
        },
      );

      it("should drop a bare name with many marks that may come from a directory starting with ..", async () => {
        const guard = await load({ read: { "..data/**": "deny" } });
        await put(join(testDir, "..data", "b.ts"));
        const marks = "1:2: ".repeat(17);
        await putLines("src/a.ts", { 1: marks });
        const result = await guard.grepResult(`b.ts:1: ${marks}\nsrc/a.ts:1: ${marks}`);
        expect(result.content[0].text).toBe(`src/a.ts:1: ${marks}`);
      });

      it("should drop only the line whose file cannot be checked", async () => {
        await symlink("loop", join(testDir, "loop"));
        await putLines("src/a.ts", { 1: "b" });
        const guard = await load(permission);
        const result = await guard.grepResult("loop/x:1: a\nsrc/a.ts:1: b");
        expect(result.content[0].text).toBe("src/a.ts:1: b");
      });

      it("should drop a bare name that may come from a directory starting with ..", async () => {
        const guard = await load({ read: { "..data/**": "deny" } });
        await putLines("b.ts", { 1: "b" });
        await putLines("src/a.ts", { 1: "c" });
        const text = "key:1: a\nb.ts:1: b\nsrc/a.ts:1: c";
        expect((await guard.grepResult(text)).content[0].text).toBe("b.ts:1: b\nsrc/a.ts:1: c");
        await put(join(testDir, "..data", "b.ts"));
        expect((await guard.grepResult(text)).content[0].text).toBe("src/a.ts:1: c");
      });

      it("should leave errors and the search of a single file alone", async () => {
        const guard = await load(permission);
        expect(await guard.grepResult("x:1: y", { isError: true })).toBeUndefined();
        expect(
          await guard.grepResult("a.ts:1: y", { input: { pattern: "y", path: "src/a.ts" } }),
        ).toBeUndefined();
      });
    });
  });

  describe("command rules", () => {
    it("should match compound, wrapped, quoted and bare commands", async () => {
      const guard = await load({ bash: { "rm *": "deny", " git  push:*": "deny" } });
      for (const command of [
        "rm",
        "rm -rf /",
        "true && rm -rf /",
        "ls; sudo -u root rm x",
        "echo $(rm x)",
        "'rm' x",
        "/bin/rm x",
        "ls\nrm x",
        "git push",
        "git push origin main",
      ]) {
        expect(await guard.call("bash", { command }), command).toContain("bash: ");
        expect(await guard.call("powershell", { command }), command).toBeDefined();
      }
      for (const command of ["rmdir x", "git pull", "echo rm", "npm run rm"]) {
        expect(await guard.call("bash", { command }), command).toBeUndefined();
      }
      expect(guard.events).toEqual(["tool_call"]);
    });

    it("should read ? and [...] as wildcards, and [ literally as well", async () => {
      const guard = await load({
        bash: { "rm ?": "deny", "mkfs.[ex]*": "deny", "test [ab] *": "deny", "a\\b *": "deny" },
        mcp: { "jira__get_?": "deny" },
      });
      for (const command of ["rm a", "ls; rm b", "mkfs.ext4 /dev/sda", "test a x", "test [ab] x"]) {
        expect(await guard.call("bash", { command }), command).toBeDefined();
      }
      expect(await guard.call("bash", { command: "a\\b c" })).toBeDefined();
      for (const command of ["rm ab", "mkfs.btrfs /dev/sda", "test c x"]) {
        expect(await guard.call("bash", { command }), command).toBeUndefined();
      }
      expect(await guard.call("mcp__jira__get_a", {})).toBeDefined();
      expect(await guard.call("mcp__jira__get_ab", {})).toBeUndefined();
    });

    it("should fold only the command name where the file system ignores case", async () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
      const guard = await load({ bash: { "git branch -D *": "deny", "RM*-X": "deny" } });
      for (const command of [
        "git branch -D x",
        "GIT branch -D x",
        "ls && Git branch -D x",
        "rm -X",
      ]) {
        expect(await guard.call("bash", { command }), command).toBeDefined();
      }
      expect(await guard.call("bash", { command: "git branch -d merged" })).toBeUndefined();
      expect(await guard.call("powershell", { command: "git branch -d merged" })).toBeDefined();
    });

    it("should read wrapper names in any case, and .exe on Windows", async () => {
      const rules: Permission = { bash: { "rm -R *": "deny" } };
      vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
      const mac = await load(rules);
      for (const command of ["SUDO rm -R x", "ls && TIMEOUT 5 /bin/RM -R x", "'Env' A=1 rm -R x"]) {
        expect(await mac.call("bash", { command }), command).toBeDefined();
      }
      expect(await mac.call("bash", { command: "SUDO rm -r x" })).toBeUndefined();
      expect(await mac.call("bash", { command: "rm.exe -R x" })).toBeUndefined();
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const windows = await load(rules);
      for (const command of ["rm.exe -R x", "/usr/bin/RM.EXE -R x", "sudo.exe rm.exe -R x"]) {
        expect(await windows.call("bash", { command }), command).toBeDefined();
      }
      expect(await windows.call("bash", { command: "rm.exe -r x" })).toBeUndefined();
    });

    it("should find the commands nested in a PowerShell line", async () => {
      const guard = await load({ bash: { "rm *": "deny" } });
      for (const command of [
        "if(1){rm x}",
        "1|%{rm x}",
        "{rm x}",
        "r`m x",
        "rm `\n x",
        ". rm x",
        "& 'rm' x",
        "$x=rm y",
        "$env:A = rm y",
        "[string]$x += rm y",
        "${x} = rm y",
        "function f { return rm x }",
        "C:\\bin\\rm.exe x",
        "RM x",
        '& "C:\\Program Files (x86)\\Tools\\rm.exe" x',
        "& '/opt/my tools/rm' x",
        "$a[0]=rm y",
        "$a.b[0].c = rm y",
        "$a,$b=rm y",
        "[int]$a[1], [int]$b = rm y",
        "$h['a;b'] = rm x",
        '$h["a|b"]=rm x',
        "$h.'a b' = rm x",
        "$h.x['a;b'].\"c d\" += & 'rm' x",
        "${h}['a;b'] = rm x",
        "<# c #> rm x",
        "<# a; b\n c #>rm x",
        "$x = <# c #> rm x",
        "@{a = <# c #> rm x}",
        "ls; & <# c #> 'rm' x",
        "$h['<#'] = rm x # '#>'",
        // Strings, comments and escapes read as PowerShell reads them.
        "$h['<#'] = <# c #> rm x",
        "# <#\n<# c #> rm x",
        "ls # it's <#\r\n<# c #> rm x",
        "ls <# ' #> 'a' # <#\n<# c #> rm x",
        '$h["a`";b"] = rm x',
        '$h["a`"#b"] = <# c #> & "C:\\my tools\\rm.exe" x',
        "[X]::'a;b' = rm x",
        "[X]::'a;b'.'c|d' += rm x",
        'return $h[\'a;b\']."c`";d" = rm x',
        'throw $h["`";"] = rm x',
        'throw $h[\'a;b\']."c`";d" = rm x',
        "throw $x = rm y",
        'exit $h["`";"] = rm x',
        'throw $h["`";"] = & \'rm\' x',
        'throw$h["`";"] = rm x',
        '$h[\'a;b\'] = $h["c`";d"] = rm x',
        "$h[$a = 'b;c'] = rm x",
        "$($h).'a;b' = rm x",
        '"$($h["a`";b"] = rm x)"',
        '$x = "$(1)`";"; $h[\'<#\'] = <# c #> rm x',
        "${a<#b} = <# c #> rm x",
        "$h[@'\n'<#\n'@] = <# c #> rm x",
      ]) {
        expect(await guard.call("powershell", { command }), command).toBeDefined();
      }
      for (const command of [
        "if(1){ls x}",
        "$x = 'rm'",
        ".\\rmdir.ps1 x",
        "$rm = 1",
        "$h['rm x'] = 1",
        "$h.'rm' = 'rm x'",
        "ls $h['a;b'] rm x",
        "$x = <# c #> 'rm x'",
        "git commit -m '<# c #> rm x'",
        "git commit -m \"$h['a'] = rm x\"",
        "git commit -m 'a' --author='<# c #> rm x'",
        "$h['a'] = 'b' # rm x",
        "ls <# rm x #>",
        "[X]::'a b' = 'rm x'",
        'throw "rm x"',
        "throw 'rm x'",
        'throw $h["`";"] = \'rm x\'',
        'exit $h["`";"] = \'rm x\'',
        'throw-custom $h["`";"] = rm x',
      ]) {
        expect(await guard.call("powershell", { command }), command).toBeUndefined();
      }
    });

    it("should read the keys and values of a PowerShell hash literal as commands", async () => {
      const guard = await load({ bash: { "rm *": "deny" } });
      // "@{" can also open a script block, so the key is not told apart.
      for (const command of [
        "@{rm = 1}",
        "@{'rm' = 1}",
        "@{a = rm x}",
        "@{'a b' = rm x}",
        "@{é = rm x}",
        "@{'it''s' = rm x}",
        '@{"a""b" = rm x}',
        "@{a = & 'rm' x}",
        "@{a = $(rm x)}",
        "@{a = @{b = rm x}}",
        "@{a = 1; b = rm x}",
        "@{a = 1\nb = rm x}",
        "icm `@{rm = 1}",
        "icm x@{rm = 1}",
        // A separator or "=" in a quoted key, and a comment after the key.
        "@{'a;b' = rm x}",
        '@{"a|b" = rm x}',
        "@{'a}b' = rm x}",
        "@{'a&(b)' = & 'rm' x}",
        "@{'a=b;c' = rm x}",
        "@{'a;b'=rm x}",
        "@{b = 1; 'a;b' = rm x}",
        "@{'@{;' = rm x}",
        "@{a <# c #> = rm x}",
        "@{'a' <# c; d = e #> = rm x}",
        "@{a <# c\n d #> = rm x}",
        "@{'a;b' <# c #> = $(rm x)}",
        "[PSCustomObject]@{'a;b' = & \"C:\\my tools\\rm.exe\" x}",
      ]) {
        expect(await guard.call("powershell", { command }), command).toBeDefined();
      }
      for (const command of ["@{a = 'rm'}", "@{a = 1; b = 2}", "@{'a;b' = 'rm'}"]) {
        expect(await guard.call("powershell", { command }), command).toBeUndefined();
      }
    });

    it("should read a long run of indexed PowerShell variables in linear time", async () => {
      const guard = await load({ bash: { "rm *": "deny" } });
      for (const run of [
        "$a[0]",
        "[int]$a",
        "$a[0],",
        "[0]",
        "a",
        "'a' ",
        "a = ",
        "''",
        '""',
        "' ",
        "@{",
        "@{a = b ",
        "@{a = 1; ",
        "=x ",
        "'=;' ",
        "<#",
        "<# #>",
        "$h['a']",
        "$h['",
        "a.'",
      ]) {
        for (const start of ["", "@{"]) {
          const command = start + run.repeat(Math.floor(9000 / run.length));
          const started = performance.now();
          await guard.call("powershell", { command: `${command} x` });
          expect(performance.now() - started, start + run).toBeLessThan(2000);
        }
      }
    });

    it("should not read the blanks around a PowerShell line", async () => {
      const guard = await load({ bash: { "rm *": "deny" } });
      const blanks = " ".repeat(5_000_000);
      const started = performance.now();
      const command = `${blanks}${"<#".repeat(4990)}${blanks}`;
      expect(await guard.call("powershell", { command })).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(2000);
      expect(
        await guard.call("powershell", { command: `${blanks}<# c #> rm x${blanks}` }),
      ).toBeDefined();
    });

    it("should refuse a hash literal with too many places a value may start", async () => {
      const guard = await load({ bash: { "rm *": "deny" } });
      const command = (equals: number) => `@{'a;b' = '${"x=".repeat(equals)}'}`;
      expect(await guard.call("powershell", { command: command(60) })).toBeUndefined();
      expect(await guard.call("powershell", { command: command(70) })).toContain("too many");
    });

    it("should apply an all-tools pattern to commands as well", async () => {
      const guard = await load({ "*": { "rm *": "deny" } });
      expect(await guard.call("bash", { command: "rm x" })).toBeDefined();
    });

    it("should refuse a command its rules take too long to check", async () => {
      const guard = await load({
        bash: Object.fromEntries(
          Array.from({ length: 40 }, (_, index) => [
            `*--------z*q${"*".repeat(index)}`,
            "deny" as const,
          ]),
        ),
      });
      // A reading per "=", each of which nearly matches every rule everywhere
      // and has all its parts, but in the wrong order.
      const command = `${`@{${"=x ".repeat(60)}sudo env q `.padEnd(9999, "-")}z`;
      const started = performance.now();
      expect(await guard.call("powershell", { command })).toContain("too long to check");
      expect(performance.now() - started).toBeLessThan(2000);
      const script = 'if (Test-Path "$x") { Copy-Item "$x/a b" -Destination $y }\n'.repeat(160);
      expect(await guard.call("powershell", { command: script })).toBeUndefined();
      expect(await guard.call("bash", { command })).toBeUndefined();
    });

    it("should not refuse a long script for having many rules that start with a wildcard", async () => {
      const guard = await load({
        bash: Object.fromEntries(
          Array.from({ length: 300 }, (_, index) => [`* --opt${index} *`, "deny" as const]),
        ),
      });
      const line =
        "const value = compute(a, 'b c') && other[1] || \"x; y\"; // --option -- a - b\n";
      const text = line.repeat(Math.floor(9800 / line.length));
      for (const [tool, command] of [
        ["powershell", `Set-Content -Path a.js -Value @'\n${text}'@`],
        ["bash", `cat > a.js <<'EOF'\n${text}EOF`],
      ] as const) {
        expect(await guard.call(tool, { command }), tool).toBeUndefined();
        expect(await guard.call(tool, { command: `${command}\nx --OPT7 --opt7 y` })).toBeDefined();
      }
    });

    it("should name the first rule that denies a command", async () => {
      const guard = await load({ bash: { "b *": "deny", "a *": "deny" } });
      expect(await guard.call("bash", { command: "a 1; b 2" })).toContain('"b *"');
    });

    it("should refuse a command too long to check", async () => {
      const guard = await load({ bash: { "rm *": "deny" } });
      expect(await guard.call("bash", { command: "x".repeat(10001) })).toContain("longer than");
    });
  });

  it("should deny whole tools by name, MCP and extension tools included", async () => {
    const guard = await load({
      write: { "*": "deny" },
      mcp__github__delete_repo: { "*": "deny" },
      "mcp__dev-db": { "*": "deny" },
      mcp: { "jira__get_*": "deny" },
      deploy: { "*": "deny" },
    });
    for (const tool of [
      "write",
      "mcp__github__delete_repo",
      "mcp__dev_db__query",
      "mcp__jira__get_issue",
      "deploy",
    ]) {
      expect(await guard.call(tool, {}), tool).toBeDefined();
    }
    for (const tool of ["edit", "mcp__github__delete_repository", "mcp__jira__add", "deployed"]) {
      expect(await guard.call(tool, { path: "a" }), tool).toBeUndefined();
    }
    const all = await load({ "*": { "*": "deny" } });
    expect(await all.call("anything", {})).toBeDefined();
  });

  it("should give a long MCP tool the hashed name Pi gives it", async () => {
    // Pi v1.12.0 `createMcpToolName("server", "tool_" + "x".repeat(60))`.
    const guard = await load({ [`mcp__server__tool_${"x".repeat(60)}`]: { "*": "deny" } });
    const hash = createHash("sha256")
      .update(`server\0tool_${"x".repeat(60)}`)
      .digest("hex")
      .slice(0, 8);
    const name = `mcp__server__tool_${"x".repeat(60)}`.slice(0, 55);
    expect(await guard.call(`${name}_${hash}`, {})).toBeDefined();
    expect(await guard.call(`${name}_00000000`, {})).toBeUndefined();
  });

  it("should let deny win over allow, and leave ask and allow rules out", async () => {
    const guard = await load({
      read: { "*": "allow", ".env": "deny", "notes/**": "ask" },
      bash: { "*": "ask" },
    });
    expect(await guard.call("read", { path: ".env" })).toBeDefined();
    expect(await guard.call("read", { path: "notes/a" })).toBeUndefined();
    expect(await guard.call("bash", { command: "ls" })).toBeUndefined();
  });

  it("should block a call it cannot check", async () => {
    await symlink("loop", join(testDir, "loop"));
    const guard = await load({ read: { ".env": "deny" }, bash: { "rm *": "deny" } });
    for (const [tool, input] of [
      ["read", {}],
      ["read", undefined],
      ["read", { path: 1 }],
      ["read", { path: "loop/x" }],
      ["read", { path: "file://%" }],
      ["read", { path: "a/".repeat(20000) }],
      ["bash", { command: ["rm"] }],
    ] as const) {
      expect(await guard.call(tool, input)).toContain("could not be checked");
    }
    const result = await guard.grepResult("a:1: K", { input: { path: 1 } });
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0].text).toContain("withheld");
  });

  it("should not block every path when a pattern itself cannot be resolved", async () => {
    await symlink("loop", join(testDir, "loop"));
    const guard = await load({ read: { "loop/x": "deny" } });
    expect(await guard.call("read", { path: "src/a.ts" })).toBeUndefined();
  });

  it("should embed patterns as data", async () => {
    const hostile = [
      '"]}]};globalThis.__piInjected=1;//',
      "`${globalThis.__piInjected=1}`",
      "\\\"\n';globalThis.__piInjected=1;'",
      "*/globalThis.__piInjected=1;/*",
      "\u2028globalThis.__piInjected=1",
    ];
    const rules = Object.fromEntries(hostile.map((pattern) => [pattern, "deny" as const]));
    const guard = await load({ read: rules, bash: rules, [hostile[0] ?? ""]: { "*": "deny" } });
    expect((globalThis as Record<string, unknown>).__piInjected).toBeUndefined();
    expect(await guard.call("read", { path: "src/a.ts" })).toBeUndefined();
    for (const command of hostile) {
      expect(await guard.call("bash", { command }), command).toBeDefined();
    }
  });

  it("should check hostile patterns in linear time", async () => {
    const stars = `${"*a".repeat(40)}*b`;
    const guard = await load({
      read: { [stars]: "deny", [`${"**/a/".repeat(40)}b`]: "deny" },
      bash: { [stars]: "deny" },
    });
    const started = performance.now();
    expect(await guard.call("read", { path: "a".repeat(250) })).toBeUndefined();
    expect(await guard.call("read", { path: "a/".repeat(500) })).toBeUndefined();
    expect(await guard.call("bash", { command: "a".repeat(9000) })).toBeUndefined();
    const nested = Array.from({ length: 1200 }, (_, index) => `{a${index}}`).join("");
    for (const command of [
      nested,
      "[".repeat(9000),
      "$a[1],".repeat(1500),
      `$a${" ".repeat(9000)}`,
      '&"'.repeat(4500),
    ]) {
      expect(await guard.call("powershell", { command })).toBeUndefined();
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("should write an empty extension when no rule is left", async () => {
    const guard = await load({ read: { "*": "allow" } });
    expect(guard.events).toEqual([]);
  });

  it("should warn about MCP rules that miss a shortened name", () => {
    const logger = createMockLogger();
    createPiPermissionsExtensionFile({
      config: {
        permission: {
          mcp: {
            "srv__*_delete_everything": "deny",
            "a__get_*": "deny",
            "b*": "deny",
            "*": "deny",
          },
          "mcp__c__*": { "*": "deny" },
        },
      },
      global: false,
      logger,
    });
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      'mcp: "srv__*_delete_everything" only for tool names of up to 64',
    );
  });

  it("should report the rules it does not enforce", () => {
    const logger = createMockLogger();
    createPiPermissionsExtensionFile({
      config: {
        permission: {
          bash: { "*": "ask", "git push *": "ask" },
          webfetch: { "evil.example": "deny" },
          read: { "!keep": "deny", "a/*/../b": "deny", [`${"{a,b}".repeat(12)}`]: "deny" },
          mcp__github__create: { "repo:acme*": "deny" },
        },
      },
      global: false,
      logger,
    });
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(6);
    expect(warnings[0]).toContain('bash: "*", bash: "git push *"');
    expect(warnings[1]).toContain('webfetch: "evil.example"');
    expect(warnings[2]).toContain('read: "!keep"');
    expect(warnings[3]).toContain('read: "a/*/../b"');
    expect(warnings[4]).toContain("more than 256 paths");
    expect(warnings[5]).toContain('mcp__github__create: "repo:acme*"');
  });
});
