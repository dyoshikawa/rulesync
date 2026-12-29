import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { load } from "js-yaml";
import { describe, expect, it } from "vite-plus/test";

import { setupTestDirectory } from "../src/test-utils/test-directories.js";

// cspell:ignore winget wingetcreate noprofile datetimeoffset

type Step = { name: string; id?: string; if?: string; env?: Record<string, string>; run?: string };
const workflow = load(
  readFileSync(new URL("../.github/workflows/publish-winget.yml", import.meta.url), "utf8"),
) as {
  on: { workflow_call: { secrets: Record<string, { required: boolean }> } };
  jobs: { submit: { "continue-on-error": string; env: Record<string, string>; steps: Step[] } };
};
const job = workflow.jobs.submit;
function getStep(name: string): Step {
  const step = job.steps.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`Missing workflow step: ${name}`);
  return step;
}

const powerShellAvailable =
  spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-Command", "exit 0"]).status === 0;
const digest = "a".repeat(64);

async function runStep({
  name,
  env = {},
  mock = "",
  installer,
  locale = "PrivacyUrl: https://example.com/privacy",
}: {
  name: string;
  env?: Record<string, string>;
  mock?: string;
  installer?: string;
  locale?: string;
}) {
  const { testDir, cleanup } = await setupTestDirectory();
  try {
    const output = join(testDir, "output.txt");
    const summary = join(testDir, "summary.txt");
    const script = join(testDir, "step.ps1");
    writeFileSync(output, "");
    writeFileSync(summary, "");
    if (installer !== undefined) {
      const manifestDir = join(
        testDir,
        "manifests",
        "manifests",
        "d",
        "dyoshikawa",
        "Rulesync",
        "57.0.0",
      );
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(join(manifestDir, "dyoshikawa.Rulesync.installer.yaml"), installer);
      writeFileSync(join(manifestDir, "dyoshikawa.Rulesync.locale.en-US.yaml"), locale);
    }
    writeFileSync(
      script,
      `$ErrorActionPreference = 'Stop'\n${mock}\n${getStep(name).run}\nif (Test-Path variable:LASTEXITCODE) { exit $LASTEXITCODE }\n`,
    );
    // No real GitHub credentials are inherited and all gh calls are mocked.
    const result = spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-File", script], {
      cwd: testDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GH_TOKEN: "",
        GITHUB_TOKEN: "",
        WINGET_CREATE_GITHUB_TOKEN: "",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        PACKAGE_ID: "dyoshikawa.Rulesync",
        VERSION: "57.0.0",
        EXPECTED_SHA256: digest,
        RELEASE_TAG: "v57.0.0",
        EVENT_NAME: "workflow_run",
        ...env,
      },
    });
    return {
      ...result,
      outputs: readFileSync(output, "utf8"),
      summary: readFileSync(summary, "utf8"),
    };
  } finally {
    await cleanup();
  }
}

const credentials = "Check submission credentials";
const mockAuth = `
function gh {
  if (($args -join ' ') -ne 'api user --silent') { throw 'Unexpected gh invocation' }
  $global:LASTEXITCODE = [int]$env:TEST_AUTH_EXIT
}
`;

const mockRelease = `
function gh {
  $global:LASTEXITCODE = 0
  $command = $args -join ' '
  switch -Wildcard ($command) {
    'api repos/dyoshikawa/rulesync/releases/tags/*' {
      '{"draft":false,"prerelease":false,"published_at":"2026-12-28T00:00:00Z","assets":[{"name":"rulesync-windows-x64.exe","digest":"sha256:${digest}","browser_download_url":"https://example.com/rulesync.exe"}]}'
    }
    'api repos/microsoft/winget-pkgs/contents/*' {
      if ($env:TEST_EXISTING -eq 'accepted') { '[{"name":"57.0.0"}]' }
      else { '[{"name":"56.0.0"}]' }
    }
    'api -X GET search/issues *' {
      if ($env:TEST_EXISTING -eq 'open') { '{"incomplete_results":false,"total_count":1,"items":[{"number":42,"html_url":"https://github.com/microsoft/winget-pkgs/pull/42"}]}' }
      else { '{"incomplete_results":false,"total_count":0,"items":[]}' }
    }
    'api --paginate repos/microsoft/winget-pkgs/pulls/*' { 'manifests/d/dyoshikawa/Rulesync/57.0.0/example.yaml' }
    default { throw 'Unexpected gh invocation' }
  }
}
`;

describe("WinGet workflow configuration", () => {
  it("makes credentials optional and isolates only automatic failures", () => {
    expect(workflow.on.workflow_call.secrets.WINGET_CREATE_GITHUB_TOKEN?.required).toBe(false);
    expect(job["continue-on-error"]).toBe("${{ github.event_name != 'workflow_dispatch' }}");
  });

  it("gates tool execution on credential readiness and keeps downloads free of step secrets", () => {
    expect(job.env.GH_TOKEN).toBeUndefined();
    expect(getStep("Check release and existing submissions").env?.GH_TOKEN).toBe(
      "${{ secrets.GITHUB_TOKEN }}",
    );
    for (const step of job.steps.slice(job.steps.indexOf(getStep(credentials)) + 1, -1)) {
      expect(step.if).toBe("steps.credentials.outputs.ready == 'true'");
    }
    expect(getStep("Download WinGet manifest creator").env).toBeUndefined();
    expect(getStep("Validate generated manifests").env?.WINGET_CREATE_GITHUB_TOKEN).toBeUndefined();
  });
});

describe.skipIf(!powerShellAvailable)("WinGet workflow scripts", () => {
  it("warns and skips when credentials are missing without calling GitHub", async () => {
    const result = await runStep({
      name: credentials,
      mock: "function gh { throw 'Unexpected gh invocation' }",
    });
    expect(result.status).toBe(0);
    expect(result.outputs).toContain("ready=false");
    expect(result.stdout).toContain("::warning::");
  });

  it("warns and skips with a rejected credential without propagating gh's exit code", async () => {
    const result = await runStep({
      name: credentials,
      mock: mockAuth,
      env: { GH_TOKEN: "mock", TEST_AUTH_EXIT: "1" },
    });
    expect(result.status).toBe(0);
    expect(result.outputs).toContain("ready=false");
    expect(result.summary).toContain("could not be authenticated");
  });

  it("allows generation with an authenticated credential", async () => {
    const result = await runStep({
      name: credentials,
      mock: mockAuth,
      env: { GH_TOKEN: "mock", TEST_AUTH_EXIT: "0" },
    });
    expect(result.status).toBe(0);
    expect(result.outputs).toContain("ready=true");
    expect(result.stdout).not.toContain("::warning::");
  });

  it.each(["", "mock"])(
    "fails a manual retry with missing or rejected credentials",
    async (token) => {
      const result = await runStep({
        name: credentials,
        mock: mockAuth,
        env: { GH_TOKEN: token, EVENT_NAME: "workflow_dispatch", TEST_AUTH_EXIT: "1" },
      });
      expect(result.status).not.toBe(0);
      expect(result.outputs).toContain("ready=false");
    },
  );

  it("skips an accepted version without implying there is an open PR", async () => {
    const result = await runStep({
      name: "Check release and existing submissions",
      mock: mockRelease,
      env: { TEST_EXISTING: "accepted" },
    });
    expect(result.status).toBe(0);
    expect(result.outputs).toContain("skip=true");
    expect(result.summary).toContain("already accepted.");
    expect(result.summary).not.toContain("open manifest PR");
  });

  it("warns with the URL of an existing community submission", async () => {
    const result = await runStep({
      name: "Check release and existing submissions",
      mock: mockRelease,
      env: { TEST_EXISTING: "open" },
    });
    expect(result.status).toBe(0);
    expect(result.outputs).toContain("skip=true");
    expect(result.stdout).toContain("::warning::");
    expect(result.summary).toContain("https://github.com/microsoft/winget-pkgs/pull/42");
  });

  it("continues for a new stable version", async () => {
    const result = await runStep({
      name: "Check release and existing submissions",
      mock: mockRelease,
    });
    expect(result.status).toBe(0);
    expect(result.outputs).toContain("skip=false");
    expect(result.outputs).toContain(`sha256=${digest}`);
  });

  it("reports a rejected submission as a step failure, without claiming success", async () => {
    const result = await runStep({
      name: "Submit WinGet pull request",
      mock: "function ./wingetcreate.exe { $global:LASTEXITCODE = 1 }",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("WinGet pull request submission failed");
    expect(result.summary).not.toContain("Submitted");
  });

  it("reports unexpected automatic failures with a retry instruction", async () => {
    const result = await runStep({ name: "Report automatic WinGet failure" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::warning::");
    expect(result.summary).toContain("do not rerun npm publishing");
    expect(getStep("Report automatic WinGet failure").if).toBe(
      "failure() && github.event_name != 'workflow_dispatch'",
    );
  });

  const baseInstaller = `Commands:\r\n- rulesync\r\nInstallers:\r\n- Architecture: x64\r\n  InstallerSha256: ${digest}\r\n`;
  it("accepts a manifest preserving alias, digest and privacy URL", async () => {
    const result = await runStep({
      name: "Validate generated manifests",
      installer: baseInstaller,
    });
    expect(result.status).toBe(0);
  });

  it.each([
    {
      installer: baseInstaller.replace("- rulesync", "- renamed"),
      error: "command alias",
    },
    {
      installer: baseInstaller.replace(digest, "b".repeat(64)),
      error: "checksum differs",
    },
    {
      installer: baseInstaller,
      locale: "PackageName: Rulesync",
      error: "privacy policy URL",
    },
  ])("rejects a manifest with $error", async ({ installer, locale, error }) => {
    const result = await runStep({ name: "Validate generated manifests", installer, locale });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(error);
  });
});
