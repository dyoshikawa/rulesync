import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { ZCODE_WORKFLOWS_DIR_PATH } from "../../constants/zcode-paths.js";
import { extractWorkflowMetaEntries, RulesyncWorkflow } from "./rulesync-workflow.js";
import { replaceWorkflowFileExtension } from "./tool-workflow.js";
import { ZcodeWorkflow } from "./zcode-workflow.js";

const rulesyncWorkflow = ({
  fileName = "audit-routes.js",
  content,
}: {
  fileName?: string;
  content: string;
}): RulesyncWorkflow =>
  new RulesyncWorkflow({
    outputRoot: "/project",
    relativeDirPath: RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH,
    relativeFilePath: fileName,
    fileContent: content,
  });

describe("extractWorkflowMetaEntries", () => {
  it("returns top-level keys and plain string values only", () => {
    const content = `// header
export const meta = {
  name: 'audit',
  "description": "Say \\"hi\\"\\nthen go", // trailing comment
  phases: [{ title: 'one', detail: 'x, y' }],
  /* skipped: 1 */
  whenToUse: \`after a deploy\`,
  model: 'a' + 'b',
}
const nested = { other: 'x' }
`;
    expect(extractWorkflowMetaEntries(content)).toEqual([
      { key: "name", value: "audit" },
      { key: "description", value: 'Say "hi"\nthen go' },
      { key: "phases" },
      { key: "whenToUse", value: "after a deploy" },
      { key: "model" },
    ]);
  });

  it("does not take a template with a substitution as a plain value", () => {
    expect(
      extractWorkflowMetaEntries("export const meta = { name: `a${x}`, description: 'd' }"),
    ).toEqual([{ key: "name" }, { key: "description", value: "d" }]);
  });

  it("returns undefined without a meta literal or when it is not closed", () => {
    expect(extractWorkflowMetaEntries("const meta = {}")).toBeUndefined();
    expect(extractWorkflowMetaEntries("export const meta = buildMeta()")).toBeUndefined();
    expect(extractWorkflowMetaEntries("export const meta = { name: 'a'")).toBeUndefined();
    expect(extractWorkflowMetaEntries("export const meta = { name: 'a }")).toBeUndefined();
  });
});

describe("replaceWorkflowFileExtension", () => {
  it("swaps a matching extension and leaves other names alone", () => {
    expect(replaceWorkflowFileExtension({ fileName: "a.js", from: ".js", to: ".dwf.ts" })).toBe(
      "a.dwf.ts",
    );
    expect(replaceWorkflowFileExtension({ fileName: "a.dwf.ts", from: ".dwf.ts", to: ".js" })).toBe(
      "a.js",
    );
    expect(replaceWorkflowFileExtension({ fileName: "a.md", from: ".js", to: ".dwf.ts" })).toBe(
      "a.md",
    );
  });
});

describe("ZcodeWorkflow", () => {
  it("uses .zcode/workflows at both scopes", () => {
    expect(ZcodeWorkflow.getSettablePaths()).toEqual({ relativeDirPath: ZCODE_WORKFLOWS_DIR_PATH });
    expect(ZcodeWorkflow.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ZCODE_WORKFLOWS_DIR_PATH,
    });
  });

  it("writes description and whenToUse into the metadata block", () => {
    const script = `export const meta = {
  name: 'audit',
  description: 'Audit: routes',
  whenToUse: 'Before a release',
  phases: [{ title: 'Scan' }],
}
return await agent('go')
`;
    const workflow = ZcodeWorkflow.fromRulesyncWorkflow({
      outputRoot: "/project",
      rulesyncWorkflow: rulesyncWorkflow({ content: script }),
      global: true,
    });
    expect(workflow.getRelativeFilePath()).toBe("audit-routes.dwf.ts");
    expect(workflow.getFileContent()).toBe(
      `/* zcode-workflow\ndescription: 'Audit: routes'\nwhenToUse: Before a release\n*/\n${script}`,
    );
    expect(workflow.toRulesyncWorkflow().getFileContent()).toBe(script);
    expect(workflow.toRulesyncWorkflow().getRelativeFilePath()).toBe("audit-routes.js");
  });

  it.each([
    { fileName: "audit routes.js", match: /not a usable name/ },
    { fileName: "...js", match: /not a usable name/ },
    { fileName: `${"a".repeat(65)}.js`, match: /not a usable name/ },
  ])("rejects the file name $fileName", ({ fileName, match }) => {
    const content = "export const meta = { name: 'a', description: 'd' }\n";
    expect(ZcodeWorkflow.getUnsupportedReason(rulesyncWorkflow({ fileName, content }))).toMatch(
      match,
    );
  });

  it("accepts a name it cannot read as a plain string", () => {
    const content = "export const meta = { name: NAME, description: 'd' }\n";
    expect(ZcodeWorkflow.getUnsupportedReason(rulesyncWorkflow({ content }))).toBeUndefined();
  });

  it("accepts a 64-character name with dots, dashes and underscores", () => {
    const fileName = `${"a".repeat(60)}.b-_.js`;
    const content = "export const meta = { name: 'a', description: 'd' }\n";
    expect(
      ZcodeWorkflow.getUnsupportedReason(rulesyncWorkflow({ fileName, content })),
    ).toBeUndefined();
  });

  it.each([
    { content: "return 1\n", match: /export const meta/ },
    {
      content: "export const meta = { name: 'a', description: 'd', model: 'x' }\n",
      match: /also declares model/,
    },
    { content: "export const meta = { name: 'a' }\n", match: /meta\.description/ },
    { content: "export const meta = { description: 'd' }\n", match: /meta\.name/ },
    { content: "export const meta = { name: '', description: 'd' }\n", match: /meta\.name/ },
    {
      content: "export const meta = { name: 'a', description: 'd', whenToUse: '' }\n",
      match: /meta\.whenToUse/,
    },
    {
      content: "export const meta = { name: 'a', description: 'ends */ here' }\n",
      match: /cannot contain/,
    },
    {
      content: "export const meta = { name: 'a', description: 'd', whenToUse: 'x\\n*/' }\n",
      match: /cannot contain/,
    },
    { content: "export const meta = { name: 'a', description: D }\n", match: /meta\.description/ },
  ])("rejects a script ZCode cannot load: $content", ({ content, match }) => {
    expect(ZcodeWorkflow.getUnsupportedReason(rulesyncWorkflow({ content }))).toMatch(match);
  });

  it("imports a file without a metadata block as is, without a warning", () => {
    const workflow = new ZcodeWorkflow({
      outputRoot: "/project",
      relativeDirPath: ZCODE_WORKFLOWS_DIR_PATH,
      relativeFilePath: "bare.dwf.ts",
      fileContent: "export const meta = { name: 'a', description: 'd' }\n",
    });
    expect(workflow.getImportLossWarning()).toBeUndefined();
    expect(workflow.toRulesyncWorkflow().getFileContent()).toBe(
      "export const meta = { name: 'a', description: 'd' }\n",
    );
  });

  it("reads a block preceded by blank lines", () => {
    const workflow = new ZcodeWorkflow({
      outputRoot: "/project",
      relativeDirPath: ZCODE_WORKFLOWS_DIR_PATH,
      relativeFilePath: "a.dwf.ts",
      fileContent: "\n\n/* zcode-workflow\ndescription: d\n*/\nreturn 1\n",
    });
    expect(workflow.getImportLossWarning()).toBeUndefined();
    expect(workflow.toRulesyncWorkflow().getFileContent()).toBe("return 1\n");
  });
});
