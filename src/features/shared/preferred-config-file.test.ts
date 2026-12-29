import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { kiloConfigCandidates } from "./kilo-config-file.js";
import { readPreferredConfigFile } from "./preferred-config-file.js";

describe("readPreferredConfigFile", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it.each<{ files: Record<string, string>; chosen: string; content: string | null }>([
    { files: {}, chosen: "kilo.jsonc", content: null },
    { files: { "kilo.json": "{}" }, chosen: "kilo.json", content: "{}" },
    { files: { "kilo.json": "{}", "kilo.jsonc": "{ }" }, chosen: "kilo.jsonc", content: "{ }" },
    { files: { "kilo.json": "" }, chosen: "kilo.json", content: "" },
    { files: { "kilo.json": "{}", "kilo.jsonc": "// x\n" }, chosen: "kilo.json", content: "{}" },
    { files: { "kilo.json": " ", "kilo.jsonc": "// x" }, chosen: "kilo.jsonc", content: "// x" },
    // A malformed file is not a blank one: the reader has to report it.
    { files: { "kilo.json": "{}", "kilo.jsonc": "/* x" }, chosen: "kilo.jsonc", content: "/* x" },
  ])("chooses $chosen among $files", async ({ files, chosen, content }) => {
    for (const [name, text] of Object.entries(files)) {
      await writeFileContent(join(testDir, name), text);
    }

    const found = await readPreferredConfigFile({
      outputRoot: testDir,
      candidates: kiloConfigCandidates({ global: false }),
    });

    expect(found).toEqual({
      relativeDirPath: ".",
      relativeFilePath: chosen,
      filePath: join(testDir, chosen),
      fileContent: content,
    });
  });
});
