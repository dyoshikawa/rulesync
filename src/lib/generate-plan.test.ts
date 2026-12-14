import { describe, expect, it } from "vite-plus/test";

import {
  buildGeneratePlan,
  buildRefusedWrites,
  countRefusedFiles,
  type RefusedWrite,
} from "./generate-plan.js";

describe("buildGeneratePlan", () => {
  it("should list writes before deletes per feature, sorted, in feature order", () => {
    const plan = buildGeneratePlan({
      featureResults: {
        mcp: { paths: [".mcp.json"] },
        rules: { paths: ["CLAUDE.md", ".claude/rules/b.md", ".claude/rules/a.md"] },
        skills: { paths: [] },
      },
      deletedPathsByFeature: {
        rules: [{ path: ".claude/rules/old.md", kind: "file" }],
        skills: [{ path: ".claude/skills/retired", kind: "directory" }],
      },
      keyOperationsByFeature: {},
    });

    expect(plan).toEqual({
      version: 4,
      operations: [
        { action: "write", kind: "file", feature: "mcp", path: ".mcp.json" },
        { action: "write", kind: "file", feature: "rules", path: ".claude/rules/a.md" },
        { action: "write", kind: "file", feature: "rules", path: ".claude/rules/b.md" },
        { action: "write", kind: "file", feature: "rules", path: "CLAUDE.md" },
        { action: "delete", kind: "file", feature: "rules", path: ".claude/rules/old.md" },
        {
          action: "delete",
          kind: "directory",
          feature: "skills",
          path: ".claude/skills/retired",
        },
      ],
    });
  });

  it("should list a feature's key operations between its file writes and its deletes", () => {
    const plan = buildGeneratePlan({
      featureResults: { mcp: { paths: [".codex/config.toml"] } },
      deletedPathsByFeature: { mcp: [{ path: ".cursor/mcp.json", kind: "file" }] },
      keyOperationsByFeature: {
        mcp: [
          {
            action: "delete",
            path: ".codex/config.toml",
            key: "mcp_servers",
            keyPath: ["mcp_servers"],
          },
        ],
      },
    });

    expect(plan).toEqual({
      version: 4,
      operations: [
        { action: "write", kind: "file", feature: "mcp", path: ".codex/config.toml" },
        {
          action: "delete",
          kind: "key",
          feature: "mcp",
          path: ".codex/config.toml",
          key: "mcp_servers",
          keyPath: ["mcp_servers"],
        },
        { action: "delete", kind: "file", feature: "mcp", path: ".cursor/mcp.json" },
      ],
    });
  });

  it("should list a path written by several targets once", () => {
    const plan = buildGeneratePlan({
      featureResults: { rules: { paths: ["AGENTS.md", "AGENTS.md"] } },
      deletedPathsByFeature: {},
      keyOperationsByFeature: {},
    });

    expect(plan.operations).toEqual([
      { action: "write", kind: "file", feature: "rules", path: "AGENTS.md" },
    ]);
  });
});

describe("buildRefusedWrites", () => {
  it("should list refused files in summary order and count a file several features refused once", () => {
    const result = {
      ...Object.fromEntries(
        [
          "ignore",
          "mcp",
          "models",
          "commands",
          "subagents",
          "skills",
          "hooks",
          "permissions",
          "checks",
          "workflows",
          "rules",
          "activation",
          "pluginManifest",
        ].flatMap((feature) => [
          [`${feature}Count`, 0],
          [`${feature}Paths`, []],
        ]),
      ),
      refusedPathsByFeature: { rules: ["AGENTS.md"], checks: ["AGENTS.md"] },
    } as unknown as Parameters<typeof buildRefusedWrites>[0];

    const refused = buildRefusedWrites(result);

    expect(refused).toEqual([
      { feature: "checks", path: "AGENTS.md" },
      { feature: "rules", path: "AGENTS.md" },
    ]);
    expect(countRefusedFiles(refused)).toBe(1);
  });

  it("should list and count the same file under two output roots apart", () => {
    const refused: RefusedWrite[] = [
      { feature: "checks", path: "a/AGENTS.md" },
      { feature: "rules", path: "a/AGENTS.md" },
      { feature: "rules", path: "b/AGENTS.md" },
    ];
    expect(countRefusedFiles(refused)).toBe(2);
  });
});
