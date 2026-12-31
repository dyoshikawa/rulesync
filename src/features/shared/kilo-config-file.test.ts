import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { readKiloImportConfig } from "./kilo-config-file.js";

describe("readKiloImportConfig", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  const write = (path: string, json: unknown): Promise<void> =>
    writeFileContent(join(testDir, path), JSON.stringify(json));

  it.each([
    { global: false, dir: "." },
    { global: false, dir: ".kilo" },
    { global: true, dir: join(".config", "kilo") },
  ])("merges kilo.jsonc over kilo.json in $dir", async ({ global, dir }) => {
    await write(join(dir, "kilo.json"), { model: "a", mcp: { x: { type: "local" } } });
    await write(join(dir, "kilo.jsonc"), { model: "b", permission: { bash: "deny" } });

    expect(await readKiloImportConfig({ outputRoot: testDir, global })).toEqual({
      relativeDirPath: dir,
      relativeFilePath: "kilo.jsonc",
      json: { model: "b", mcp: { x: { type: "local" } }, permission: { bash: "deny" } },
    });
  });

  it("merges a server both files state as Kilo does", async () => {
    const headers = { Authorization: "token" };
    const remote = { type: "remote", url: "https://a.example", headers, oauth: { clientId: "c" } };
    await write("kilo.json", {
      mcp: { toggled: remote, moved: remote, retyped: { ...remote, enabled: false, timeout: 5 } },
    });
    await write("kilo.jsonc", {
      mcp: {
        toggled: { enabled: false },
        moved: { url: "https://b.example" },
        retyped: { type: "local", command: ["x"] },
      },
    });

    const { json } = await readKiloImportConfig({ outputRoot: testDir, global: false });

    expect(json.mcp).toEqual({
      toggled: { ...remote, enabled: false },
      // The token was written for the other URL.
      moved: { type: "remote", url: "https://b.example" },
      retyped: { type: "local", command: ["x"], enabled: false, timeout: 5 },
    });
  });

  it("keeps the rule order, and a catch-all stated as a string", async () => {
    await write("kilo.json", { permission: "deny" });
    await write("kilo.jsonc", { permission: { read: "allow", bash: "ask" } });

    const { json } = await readKiloImportConfig({ outputRoot: testDir, global: false });

    expect(Object.entries(json.permission ?? {})).toEqual([
      ["*", "deny"],
      ["read", "allow"],
      ["bash", "ask"],
    ]);
  });

  it.each([
    ["ask", { bash: "deny", "*": "ask" }],
    [null, { bash: "deny" }],
  ])("keeps the rules of kilo.json when kilo.jsonc states %j", async (permission, expected) => {
    await write("kilo.json", { permission: { bash: "deny" } });
    await write("kilo.jsonc", { permission });

    const { json } = await readKiloImportConfig({ outputRoot: testDir, global: false });

    expect(json.permission).toEqual(expected);
  });

  it("refuses a malformed kilo.json beside kilo.jsonc", async () => {
    await writeFileContent(join(testDir, "kilo.json"), '{ "mcp');
    await write("kilo.jsonc", { permission: {} });

    await expect(readKiloImportConfig({ outputRoot: testDir, global: false })).rejects.toThrow(
      join(testDir, "kilo.json"),
    );
  });
});
