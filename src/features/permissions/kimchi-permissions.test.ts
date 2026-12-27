import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { KimchiPermissions } from "./kimchi-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

/** The keys of Kimchi's strict schema; any other makes it reject the file. */
const KIMCHI_KEYS = ["defaultMode", "allow", "deny", "classifierTimeoutMs", "classifierMaxTotalMs"];

describe("KimchiPermissions", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const generate = async (permission: Record<string, unknown>) => {
    const logger = createMockLogger();
    const file = await KimchiPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger,
      rulesyncPermissions: new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission }),
      }),
    });
    const parsed: Record<string, unknown> & { allow?: string[]; deny?: string[] } = JSON.parse(
      file.getFileContent() || "{}",
    );
    return {
      parsed,
      warnings: logger.warn.mock.calls.map(([message]) => String(message)).join("\n"),
    };
  };

  const writeExisting = (content: unknown) =>
    writeFileContent(join(testDir, ".kimchi", "permissions.json"), JSON.stringify(content));

  const importRules = async (content: unknown) => {
    await writeExisting(content);
    const file = await KimchiPermissions.fromFile({ outputRoot: testDir });
    return JSON.parse(file.toRulesyncPermissions({ logger: createMockLogger() }).getFileContent())
      .permission;
  };

  it("should use .kimchi/permissions.json and the harness permissions.json", () => {
    expect(KimchiPermissions.getSettablePaths()).toEqual({
      relativeDirPath: ".kimchi",
      relativeFilePath: "permissions.json",
    });
    expect(KimchiPermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".config", "kimchi", "harness"),
      relativeFilePath: "permissions.json",
    });
  });

  it("should write only allow and deny, in Kimchi's rule syntax", async () => {
    const { parsed, warnings } = await generate({
      bash: { "git *": "allow", "rm -rf *": "deny" },
      edit: { "src/**": "allow", "/etc/**": "deny" },
      webfetch: { "*": "allow" },
      websearch: { "*": "deny" },
    });
    expect(parsed).toEqual({
      allow: ["bash(git *)", "edit(src/**)", "web_fetch"],
      deny: ["bash(rm -rf *)", "edit(/etc/**)", "web_search"],
    });
    expect(Object.keys(parsed).every((key) => KIMCHI_KEYS.includes(key))).toBe(true);
    expect(warnings).toBe("");
  });

  it("should deny a relative path in its absolute spelling too", async () => {
    const { parsed } = await generate({
      read: { ".env": "deny", "~/.ssh/**": "deny", "**/*.pem": "deny" },
    });
    // The last spelling of each group matches `./.env` and `../.env`.
    expect(parsed.deny).toEqual([
      "read(.env)",
      "read(**/.env)",
      "read(*(.|/)**/.env)",
      "read(~/.ssh/**)",
      "read(.ssh/**)",
      "read(**/.ssh/**)",
      "read(*(.|/)**/.ssh/**)",
      "read(**/*.pem)",
      "read(*(.|/)**/*.pem)",
    ]);
  });

  it("should not let a catch-all allow of a file tool approve the shell program", async () => {
    const { parsed } = await generate({ glob: { "*": "allow" }, grep: { "*": "deny" } });
    // A bare `find` would also match `find . -delete` in Bash.
    expect(parsed).toEqual({ allow: ["find(**)"], deny: ["grep"] });
  });

  it("should leave an ask out, withhold the allows it overlaps, and say so", async () => {
    const { parsed, warnings } = await generate({
      bash: { "git *": "allow", "git push *": "ask", "npm test": "allow" },
      edit: { "*": "ask", "docs/**": "allow" },
    });
    expect(parsed).toEqual({ allow: ["bash(npm test)"] });
    expect(warnings).toContain("bash: git push *");
    expect(warnings).toContain('no "ask" list');
  });

  it("should withhold a web allow beside a URL deny it cannot write", async () => {
    const { parsed, warnings } = await generate({
      webfetch: { "*": "allow", "https://evil.example/*": "deny" },
    });
    expect(parsed).toEqual({});
    expect(warnings).toContain("evil.example");
  });

  it("should apply the all-tools denies to every mapped tool", async () => {
    const all = await generate({ "*": { "*": "deny" }, bash: { "git *": "allow" } });
    expect(all.parsed.allow).toBeUndefined();
    expect((all.parsed.deny ?? []).toSorted()).toEqual([
      "bash",
      "edit",
      "find",
      "grep",
      "ls",
      "mcp",
      "read",
      "web_fetch",
      "web_search",
      "write",
    ]);

    expect(all.warnings).toContain("directTools");

    const some = await generate({ "*": { ".env": "deny", "sudo *": "deny" } });
    expect(some.parsed.deny).toEqual(
      expect.arrayContaining(["bash(sudo *)", "read(.env)", "edit(**/.env)", "write(.env)"]),
    );
  });

  it("should not write an all-tools allow", async () => {
    const { parsed, warnings } = await generate({ "*": { "*": "allow" } });
    expect(parsed).toEqual({});
    expect(warnings).toContain('under "*"');
  });

  it("should own an ls or mcp allow while a category covers it, but never a deny", async () => {
    await writeExisting({ allow: ["mcp", "ls"], deny: ["ls"] });
    expect((await generate({ "*": { "*": "ask" } })).parsed).toEqual({ deny: ["ls"] });
    expect((await generate({ bash: { "npm test": "allow" } })).parsed).toEqual({
      allow: ["mcp", "bash(npm test)"],
      deny: ["ls"],
    });
  });

  it("should keep hand-written ls and mcp denies beside an all-tools ask", async () => {
    await writeExisting({ deny: ["mcp", "ls"] });
    const { parsed, warnings } = await generate({ "*": { "*": "ask" } });
    expect(parsed).toEqual({ deny: ["mcp", "ls"] });
    expect(warnings).not.toContain("removing the deny");
  });

  it("should write the catch-all MCP deny as Kimchi's gateway tool", async () => {
    const { parsed, warnings } = await generate({ "mcp__*": { "*": "deny" } });
    expect(parsed).toEqual({ deny: ["mcp"] });
    expect(warnings).toContain("directTools");
    expect(await importRules(parsed)).toEqual({ "mcp__*": { "*": "deny" } });
  });

  it("should write both readings of a trailing :* deny, and only the literal allow", async () => {
    const { parsed } = await generate({
      bash: { "npm run deploy:*": "deny", "npm run test:*": "allow" },
    });
    expect(parsed).toEqual({
      allow: ["bash(npm run test:**)"],
      deny: ["bash(npm run deploy:*)", "bash(npm run deploy:**)"],
    });
    expect(await importRules(parsed)).toEqual({
      bash: { "npm run deploy:*": "deny", "npm run test:*": "allow" },
    });
  });

  it("should widen a ? of a command deny and leave such an allow out", async () => {
    const { parsed, warnings } = await generate({ bash: { "rm ?": "deny", "ls ?": "allow" } });
    expect(parsed).toEqual({ deny: ["bash(rm *)"] });
    expect(warnings).toContain("bash: ls ?");
  });

  it("should not write a path Kimchi would negate, and withhold the allows it covers", async () => {
    const { parsed, warnings } = await generate({
      read: { "!secret": "deny", "**": "allow" },
      edit: { "!x": "allow" },
    });
    expect(parsed).toEqual({});
    expect(warnings).toContain("read: !secret");
    expect(warnings).toContain("edit: !x");
  });

  it("should read a trailing slash as the whole directory", async () => {
    const { parsed } = await generate({ edit: { "docs/": "allow", "/etc/": "deny" } });
    expect(parsed).toEqual({ allow: ["edit(docs/**)"], deny: ["edit(/etc/**)"] });
  });

  it("should remove a bare program allow that answers a bash ask", async () => {
    await writeExisting({ allow: ["sudo", "Sudo", "npm", "lsp_rename"] });
    const { parsed, warnings } = await generate({ bash: { "sudo *": "ask" } });
    expect(parsed).toEqual({ allow: ["npm", "lsp_rename"] });
    expect(warnings).toContain('"sudo"');
    // Kimchi lowercases rule names.
    expect(warnings).toContain('"Sudo"');
  });

  it("should skip MCP categories and point at disabledTools", async () => {
    const { parsed, warnings } = await generate({ mcp__github__delete: { "*": "deny" } });
    expect(parsed).toEqual({});
    expect(warnings).toContain("disabledTools");
  });

  it("should keep the mode and the rules of tools the config does not name", async () => {
    await writeExisting({
      defaultMode: "default",
      classifierTimeoutMs: 5000,
      allow: ["bash(old *)", "edit(docs/**)", "lsp_rename"],
      deny: ["bash(curl *)", "rm", "write(.env)"],
    });
    const { parsed, warnings } = await generate({ bash: { "git *": "allow" } });
    expect(parsed).toEqual({
      defaultMode: "default",
      classifierTimeoutMs: 5000,
      allow: ["edit(docs/**)", "lsp_rename", "bash(git *)"],
      deny: ["rm", "write(.env)"],
    });
    // A hand-written deny never goes without a word.
    expect(warnings).toContain("bash(curl *)");
  });

  it("should write the same file on a second run", async () => {
    const permission = { "*": { ".env": "deny" }, bash: { "git *": "allow", "rm *": "deny" } };
    await writeExisting({ allow: ["lsp_rename"], deny: ["write(/etc/**)"] });
    const first = await generate(permission);
    await writeExisting(first.parsed);
    const second = await generate(permission);
    expect(second.parsed).toEqual(first.parsed);
    expect(second.parsed.deny?.[0]).toBe("write(/etc/**)");
  });

  it("should warn about a key that makes Kimchi reject the whole file", async () => {
    await writeExisting({ ask: ["bash(git push *)"], deny: ["rm"] });
    const { parsed, warnings } = await generate({ bash: { "git *": "allow" } });
    expect(parsed.ask).toEqual(["bash(git push *)"]);
    expect(warnings).toContain("rejects the whole file");
  });

  it("should import rules, folding what generate adds", async () => {
    expect(
      await importRules({
        allow: ["Bash(git:*)", "bash", "find(**)", "web_fetch", "lsp_rename"],
        deny: [
          "read(.env)",
          "read(**/.env)",
          "read(*(.|/)**/.env)",
          // Not the full group generate writes, so both are the user's.
          "grep(a)",
          "grep(**/a)",
          "edit(*(.|/)**/*.pem)",
          'web_fetch({"url":"x"})',
        ],
      }),
    ).toEqual({
      bash: { "git *": "allow", "*": "allow" },
      glob: { "*": "allow" },
      webfetch: { "*": "allow" },
      read: { ".env": "deny" },
      grep: { a: "deny", "**/a": "deny" },
      edit: { "**/*.pem": "deny" },
    });
  });

  it("should read back every deny it writes", async () => {
    const permission = {
      bash: { "npm run x:*": "deny", "rm *": "deny" },
      read: { "~/.ssh/**": "deny", ".env": "deny", "**/*.pem": "deny", "/etc/**": "deny" },
    };
    expect(await importRules((await generate(permission)).parsed)).toEqual(permission);
  });

  it("should read a rule in both lists as a deny", async () => {
    expect(await importRules({ allow: ["bash(rm *)"], deny: ["bash(rm *)"] })).toEqual({
      bash: { "rm *": "deny" },
    });
  });
});
