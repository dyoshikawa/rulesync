import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { readFileContent, writeFileContent } from "../utils/file.js";
import { runGenerate, useGlobalTestDirectories, useTestDirectory } from "./e2e-helper.js";

describe("E2E: takt Tool x Feature matrix (1:1 facet mapping)", () => {
  const { getTestDir } = useTestDirectory();

  it("generates rules, commands, subagents, and skills into their dedicated facet dirs", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
      `---
targets: ["*"]
---
Rule body for style.
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review.md"),
      `---
description: "Review"
targets: ["*"]
---
Command body for review.
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
      `---
targets: ["*"]
name: planner
description: "plans"
---
Subagent body for planner.
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "runbook", "SKILL.md"),
      `---
name: runbook
description: "Runbook skill"
targets: ["*"]
---
Skill body for runbook.
`,
    );

    await runGenerate({
      target: "takt",
      features: "rules,commands,subagents,skills",
    });

    expect(
      await readFileContent(join(testDir, ".takt", "facets", "policies", "style.md")),
    ).toContain("Rule body for style.");
    // Takt's interactive assistant reads only the files listed here.
    expect(await readFileContent(join(testDir, ".takt", "config.yaml"))).toContain(
      "    - .takt/facets/policies/style.md",
    );
    expect(
      await readFileContent(join(testDir, ".takt", "facets", "instructions", "review.md")),
    ).toContain("Command body for review.");
    expect(
      await readFileContent(join(testDir, ".takt", "facets", "personas", "planner.md")),
    ).toContain("Subagent body for planner.");
    expect(
      await readFileContent(join(testDir, ".takt", "facets", "knowledge", "runbook.md")),
    ).toContain("Skill body for runbook.");
  });

  it("generates commands and skills into separate facet dirs with shared stems (no collision)", async () => {
    const testDir = getTestDir();

    // Both share the stem `review` but target different facet directories now:
    // commands → instructions/, skills → knowledge/
    await writeFileContent(
      join(testDir, RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review.md"),
      `---
description: "Review"
targets: ["*"]
---
Command body for review.
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md"),
      `---
name: review
description: "Review skill"
targets: ["*"]
---
Skill body for review.
`,
    );

    await runGenerate({
      target: "takt",
      features: "commands,skills",
    });

    expect(
      await readFileContent(join(testDir, ".takt", "facets", "instructions", "review.md")),
    ).toContain("Command body for review.");
    expect(
      await readFileContent(join(testDir, ".takt", "facets", "knowledge", "review.md")),
    ).toContain("Skill body for review.");
  });

  it("redirects a rule to the output-contracts facet via takt.facet", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "review-format.md"),
      `---
targets: ["*"]
takt:
  facet: output-contracts
---
Review output contract body.
`,
    );

    await runGenerate({
      target: "takt",
      features: "rules",
    });

    expect(
      await readFileContent(
        join(testDir, ".takt", "facets", "output-contracts", "review-format.md"),
      ),
    ).toContain("Review output contract body.");
  });

  it("writes a workflow-wide rule file via takt.facet: workflow-rules", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "findings-handling.md"),
      `---
targets: ["*"]
takt:
  facet: workflow-rules
---
Workflow-wide rule body.
`,
    );

    await runGenerate({
      target: "takt",
      features: "rules",
    });

    expect(
      await readFileContent(join(testDir, ".takt", "workflows", "rules", "findings-handling.md")),
    ).toContain("Workflow-wide rule body.");
  });
});

describe("E2E: takt workflow-wide rules (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("writes a takt.facet: workflow-rules rule to ~/.takt/workflows/rules/", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "findings-handling.md"),
      `---
targets: ["*"]
takt:
  facet: workflow-rules
---
Global workflow-wide rule body.
`,
    );

    await runGenerate({
      target: "takt",
      features: "rules",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(
      await readFileContent(join(homeDir, ".takt", "workflows", "rules", "findings-handling.md")),
    ).toContain("Global workflow-wide rule body.");
  });
});
