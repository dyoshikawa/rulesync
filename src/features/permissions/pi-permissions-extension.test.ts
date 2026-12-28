import { createHash } from "node:crypto";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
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
  grepResult: (text: string, input?: Record<string, unknown>) => Promise<any>;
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
      grepResult: async (text, input = { pattern: "x" }) =>
        handlers.get("tool_result")?.(
          { toolName: "grep", input, content: [{ type: "text", text }], isError: false },
          { cwd },
        ),
    };
  }

  async function put(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "x");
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

    it("should leave lines of denied files out of a grep result", async () => {
      const guard = await load({ read: { ".env": "deny", "secrets/**": "deny" } });
      const kept = "src/a.ts:3: KEY\nsrc/a.ts-4- see .env:1: x";
      const result = await guard.grepResult(
        `.env:1: KEY=1\n${kept}\napp/.env-2- B=2\nsecrets/k:12: KEY`,
      );
      expect(result.content[0].text).toBe(
        `${kept}\n\n[3 line(s) left out: their files are denied by rulesync rules]`,
      );
      expect(await guard.grepResult(kept)).toBeUndefined();
      // A search below the denied directory prints names relative to it.
      expect((await guard.grepResult(".env:1: K", { path: "src" })).content[0].text).not.toContain(
        "K",
      );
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

    it("should apply an all-tools pattern to commands as well", async () => {
      const guard = await load({ "*": { "rm *": "deny" } });
      expect(await guard.call("bash", { command: "rm x" })).toBeDefined();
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
    const result = await guard.grepResult("a:1: K", { path: 1 as unknown as string });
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
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("should write an empty extension when no rule is left", async () => {
    const guard = await load({ read: { "*": "allow" } });
    expect(guard.events).toEqual([]);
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
