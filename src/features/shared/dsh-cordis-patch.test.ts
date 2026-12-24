import { describe, expect, it } from "vite-plus/test";

import { hasDshHooksRow, withDshHooksRow } from "./dsh-cordis-patch.js";

const ROW_LINES = `    - id: rulesync-hooks
      name: ./plugins/rulesync-hooks.mjs
`;
const ROW_ENTRY = `- insert:\n${ROW_LINES}`;

const USER_PATCHES = `# machine-local preferences
- id: web-settings # keep
  config:
    port: !!js ctx.webStartup.port ?? 3080
`;

const mount = (fileContent: string) => withDshHooksRow({ fileContent, mounted: true });
const unmount = (fileContent: string) => withDshHooksRow({ fileContent, mounted: false });

describe("the hooks row of the DeepSeek Harness home patch layer", () => {
  it("is appended to a file without touching its comments and formatting, and cut out again", () => {
    expect(mount(USER_PATCHES)).toBe(USER_PATCHES + ROW_ENTRY);
    expect(unmount(USER_PATCHES + ROW_ENTRY)).toBe(USER_PATCHES);
  });

  it("starts a new file, and leaves an empty list when it was alone", () => {
    // dsh fails at startup on a patch file without a list, even a blank one.
    expect(mount("")).toBe(ROW_ENTRY);
    expect(unmount(ROW_ENTRY)).toBe("[]\n");
    expect(unmount(`# mine\n${ROW_ENTRY}`)).toBe("# mine\n[]\n");
    expect(mount("# mine\n[]\n")).toBe(`# mine\n${ROW_ENTRY}`);
  });

  it("leaves a file that already is right byte for byte alone", () => {
    const quoted = `- insert:\n    - {id: "rulesync-hooks", name: './plugins/rulesync-hooks.mjs'}\n`;
    expect(mount(quoted)).toBe(quoted);
    expect(unmount(USER_PATCHES)).toBe(USER_PATCHES);
  });

  it("falls back to serializing the list where a text edit cannot give the right one", () => {
    expect(mount("[]\n")).toBe(ROW_ENTRY);
    expect(mount("[{id: web-settings, disabled: !!js process.env.CI}]")).toBe(
      `- id: web-settings\n  disabled: !!js process.env.CI\n${ROW_ENTRY}`,
    );
  });

  it("repairs a row that drifted where it stands, keeping its id and dropping copies", () => {
    const drifted = `- insert:
    - id: my-guard
      name: ./plugins/rulesync-hooks.mjs
      disabled: true
    - id: other
      name: ./plugins/other.mjs
- insert:
    - id: rulesync-hooks
      name: ./plugins/rulesync-hooks.mjs
`;
    expect(mount(drifted)).toBe(`- insert:
    - id: my-guard
      name: ./plugins/rulesync-hooks.mjs
    - id: other
      name: ./plugins/other.mjs
`);
  });

  it("does not take over a row of another plugin that uses its id", () => {
    const taken = `- insert:
    - id: rulesync-hooks
      name: ./plugins/mine.mjs
`;
    expect(mount(taken)).toBe(`${taken}- insert:
    - id: rulesync-hooks-2
      name: ./plugins/rulesync-hooks.mjs
`);
    expect(hasDshHooksRow(taken)).toBe(false);
    expect(unmount(taken)).toBe(taken);
  });

  it("removes the row alone from an entry that holds others or a position", () => {
    const rows = `- insert:
${ROW_LINES}    - id: mcp-docs
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: docs
- id: group
  insert:
${ROW_LINES}`;
    expect(unmount(rows)).toBe(`- insert:
    - id: mcp-docs
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: docs
- id: group
`);
  });

  it("keeps an id-targeted entry that turns the plugin off", () => {
    const off = `- id: rulesync-hooks\n  disabled: true\n`;
    expect(mount(off)).toBe(off + ROW_ENTRY);
    expect(unmount(off + ROW_ENTRY)).toBe(off);
  });

  it("refuses a file that is not a list of patches", () => {
    expect(() => mount("plugins: {}\n")).toThrow(/must be a YAML list/);
    expect(() => mount("- insert: [\n")).toThrow(/Failed to parse DeepSeek Harness/);
  });
});
