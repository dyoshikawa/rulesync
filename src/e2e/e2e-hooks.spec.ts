import { dirname, join } from "node:path";

import { load } from "js-yaml";
import * as smolToml from "smol-toml";
import { describe, expect, it } from "vite-plus/test";

import { CLAUDECODE_SETTINGS_SCHEMA_URL } from "../constants/claudecode-paths.js";
import { openbitfunGlobalConfigDir } from "../constants/openbitfun-paths.js";
import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { zeroGlobalConfigDir } from "../constants/zero-paths.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { fileExists, readFileContent, removeFile, writeFileContent } from "../utils/file.js";
import { getHermesagentGlobalDir } from "../utils/hermesagent.js";
import {
  assertGenerateMatrixCoversTargets,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

/**
 * Verify that a parsed hooks config preserves the canonical command paths
 * configured in the rulesync source. Event-name casing/mapping varies per tool
 * (e.g. claudecode uses PascalCase `Stop`), and so does the file shape — Factory
 * Droid's standalone `hooks.json` is keyed directly by event name with no
 * `hooks` wrapper — so checking the command paths anywhere in the serialized
 * file is the most tool-agnostic assertion.
 */
function assertHookCommandsPreserved(parsed: { hooks?: unknown }): void {
  expect(Object.keys(parsed).length).toBeGreaterThan(0);
  const serialized = JSON.stringify(parsed.hooks ?? parsed);
  expect(serialized).toContain(".rulesync/hooks/session-start.sh");
  expect(serialized).toContain(".rulesync/hooks/audit.sh");
}

// Targets that emit a Claude-shaped `{ hooks: { <Event>: [...] } }` document
// and differ only in how they spell the canonical `sessionStart` / `stop`
// events. Every one of them writes hook commands verbatim (no
// `$CLAUDE_PROJECT_DIR` prefix — that is Claude Code's own convention).
// See the CANONICAL_TO_<TOOL>_EVENT_NAMES maps in src/types/hooks.ts.
const hooksKeyedEventNames: Record<string, { sessionStart: string; stop: string }> = {
  // Cursor uses camelCase event names.
  cursor: { sessionStart: "sessionStart", stop: "stop" },
  // Copilot and Copilot CLI use camelCase event names and both map the
  // canonical `stop` event to `agentStop`.
  copilot: { sessionStart: "sessionStart", stop: "agentStop" },
  copilotcli: { sessionStart: "sessionStart", stop: "agentStop" },
  // AugmentCode mirrors Claude's PascalCase event names but emits commands
  // verbatim (AUGMENT_PROJECT_DIR is a runtime env var, not an inline prefix).
  augmentcode: { sessionStart: "SessionStart", stop: "Stop" },
  // IBM Bob stores Claude-style PascalCase events under the top-level `hooks`
  // key of .bob/settings.json.
  bob: { sessionStart: "SessionStart", stop: "Stop" },
  // Qwen Code uses Claude-style PascalCase event names under the `hooks` key
  // of .qwen/settings.json, but its mapping differs from Gemini CLI:
  // `stop` → `Stop` (NOT Gemini's AfterAgent).
  qwencode: { sessionStart: "SessionStart", stop: "Stop" },
  // Tabnine CLI stores PascalCase events under the `hooks` key of
  // .tabnine/agent/settings.json: `stop` → `AfterAgent`; hook timeouts are
  // written in milliseconds.
  tabnine: { sessionStart: "SessionStart", stop: "AfterAgent" },
  // Snowflake Cortex Code stores Claude-style PascalCase events under the
  // `hooks` key of .cortex/settings.json (project) and
  // ~/.snowflake/cortex/hooks.json (global); commands are anchored with
  // $CORTEX_PROJECT_DIR only when they start with `./`.
  cortexcode: { sessionStart: "SessionStart", stop: "Stop" },
  // TRAE stores Claude-style PascalCase events under the `hooks` key of the
  // dedicated .trae/hooks.json in both scopes.
  trae: { sessionStart: "SessionStart", stop: "Stop" },
  // CodeBuddy Code stores Claude-style PascalCase events under the `hooks`
  // key of .codebuddy/settings.json in both scopes; commands are written
  // verbatim.
  codebuddy: { sessionStart: "SessionStart", stop: "Stop" },
  // fx reads Claude-style PascalCase events from the `hooks` key of
  // .fx/hooks.json in both scopes; dot-relative commands are anchored with
  // `$FX_PROJECT_DIR`, other commands are written verbatim.
  fx: { sessionStart: "SessionStart", stop: "Stop" },
  // Kimchi reads Claude-style PascalCase events from the `hooks` key of
  // .kimchi/hooks.json (project only); commands are written verbatim.
  kimchi: { sessionStart: "SessionStart", stop: "Stop" },
  // Freehand reads its four snake_case events from the `hooks` key of the user
  // ~/.freehand/config.json (global only); commands are written verbatim.
  freehand: { sessionStart: "on_session_start", stop: "post_turn" },
  // Command Code stores Claude-style PascalCase events under the `hooks` key
  // of .commandcode/settings.json in both scopes; commands are anchored with
  // $COMMANDCODE_PROJECT_DIR only when they start with `./`.
  commandcode: { sessionStart: "SessionStart", stop: "Stop" },
  // Continue stores Claude-style PascalCase events under the `hooks` key of
  // .continue/settings.json in both scopes; commands are anchored with
  // $CONTINUE_PROJECT_DIR only when they start with `./`.
  continue: { sessionStart: "SessionStart", stop: "Stop" },
  // Letta Code stores Claude-style PascalCase events under the `hooks` key of
  // .letta/settings.json in both scopes; hooks run with the project directory
  // as their working directory, so commands are written verbatim.
  lettacode: { sessionStart: "SessionStart", stop: "Stop" },
  // Qoder stores Claude-style PascalCase events under the `hooks` key of
  // .qoder/settings.json in both scopes; commands are anchored with
  // $QODER_PROJECT_DIR only when they start with `./`.
  qoder: { sessionStart: "SessionStart", stop: "Stop" },
  // Qoder CN writes the same shape (project file shared with Qoder).
  qodercn: { sessionStart: "SessionStart", stop: "Stop" },
};

function assertHooksKeyedEvents({
  target,
  parsed,
}: {
  target: string;
  parsed: { hooks?: Record<string, unknown> };
}): void {
  const eventNames = hooksKeyedEventNames[target];
  expect(eventNames).toBeDefined();
  expect(parsed.hooks).toBeDefined();
  expect(parsed.hooks?.[eventNames?.sessionStart ?? ""]).toBeDefined();
  expect(parsed.hooks?.[eventNames?.stop ?? ""]).toBeDefined();
  const serialized = JSON.stringify(parsed.hooks);
  expect(serialized).toContain(".rulesync/hooks/session-start.sh");
  expect(serialized).toContain(".rulesync/hooks/audit.sh");
  expect(serialized).not.toContain("$CLAUDE_PROJECT_DIR");
}

/**
 * OpenCode-family targets that write a JavaScript plugin. OpenCode 2.x
 * (`opencode`) emits a V2 `{ id, setup }` plugin reading lifecycle events from
 * `ctx.event.subscribe()`; OpenCode 1.x (`opencodev1`) and its MiMo Code
 * distribution keep the V1 `RulesyncHooksPlugin` module.
 */
const OPENCODE_PLUGIN_TARGETS: ReadonlySet<string> = new Set([
  "opencode",
  "opencodev1",
  "mimocode",
]);

function assertOpencodePluginHooks({
  target,
  generatedContent,
}: {
  target: string;
  generatedContent: string;
}): void {
  if (target === "opencode") {
    expect(generatedContent).toContain("export default {");
    expect(generatedContent).toContain("setup: async (ctx) => {");
    expect(generatedContent).not.toContain("RulesyncHooksPlugin");
    expect(generatedContent).toContain('"session.created"');
    expect(generatedContent).toContain('ctx.session.hook("experimental.idle"');
  } else {
    expect(generatedContent).toContain("export const RulesyncHooksPlugin");
    expect(generatedContent).toContain('"session.created"');
    expect(generatedContent).toContain('"session.idle"');
  }
  expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");
  expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
}

function isPiExtensionTarget(target: string): target is "pi" | "omp" | "gajaecode" {
  return target === "pi" || target === "omp" || target === "gajaecode";
}

/**
 * Pi, its fork oh-my-pi and oh-my-pi's descendant Gajae-Code emit a TypeScript
 * extension subscribing to snake_case extension events (sessionStart →
 * session_start). Pi maps stop to agent_before_settle; oh-my-pi has no
 * agent_before_settle and maps stop to its own session_stop event instead, and
 * Gajae-Code, which has neither, maps it to agent_end.
 */
function assertPiExtensionHooks({
  target,
  generatedContent,
}: {
  target: "pi" | "omp" | "gajaecode";
  generatedContent: string;
}): void {
  expect(generatedContent).toContain('pi.on("session_start"');
  expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");
  if (target === "pi") {
    expect(generatedContent).toContain('from "@earendil-works/pi-coding-agent"');
    expect(generatedContent).toContain('pi.on("agent_before_settle"');
    expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
  } else if (target === "gajaecode") {
    expect(generatedContent).toContain('from "@gajae-code/coding-agent"');
    expect(generatedContent).toContain('pi.on("session_context_clear"');
    expect(generatedContent).not.toContain("agent_before_settle");
    expect(generatedContent).not.toContain("session_stop");
    expect(generatedContent).toContain('pi.on("agent_end"');
    expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
  } else {
    expect(generatedContent).toContain('from "@oh-my-pi/pi-coding-agent"');
    expect(generatedContent).not.toContain("agent_before_settle");
    expect(generatedContent).toContain('pi.on("session_stop"');
    expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
  }
}

// Tools whose event mapping/serialization needs a
// bespoke assertion (vibe, devin, reasonix) live in their own standalone `it`s
// below; `hooksProjectStandaloneTargets` lists them so the completeness check
// still accounts for them. The check only enforces that this enumeration matches
// the processor's declared target set — it does NOT verify a matching standalone
// `it` exists for each name, so keep this list in sync with the actual `it`s by hand.
const hooksGenerateTargets = [
  { target: "amp", outputPath: join(".amp", "plugins", "rulesync-hooks.ts") },
  { target: "claudecode", outputPath: join(".claude", "settings.json") },
  { target: "claudecode-plugin", outputPath: join("hooks", "hooks.json") },
  { target: "zcode-plugin", outputPath: join("hooks", "hooks.json") },
  { target: "cursor", outputPath: join(".cursor", "hooks.json") },
  { target: "mimocode", outputPath: join(".mimocode", "plugins", "rulesync-hooks.js") },
  { target: "opencode", outputPath: join(".opencode", "plugins", "rulesync-hooks.js") },
  { target: "opencodev1", outputPath: join(".opencode", "plugins", "rulesync-hooks.js") },
  { target: "kilo", outputPath: join(".kilo", "plugins", "rulesync-hooks.js") },
  { target: "pi", outputPath: join(".pi", "extensions", "rulesync-hooks.ts") },
  { target: "omp", outputPath: join(".omp", "extensions", "rulesync-hooks.ts") },
  { target: "codexcli", outputPath: join(".codex", "hooks.json") },
  { target: "codexcli-plugin", outputPath: join("hooks", "hooks.json") },
  { target: "openbitfun", outputPath: join(".openbitfun", "config", "hooks.json") },
  { target: "openhands", outputPath: join(".openhands", "hooks.json") },
  { target: "qwencode", outputPath: join(".qwen", "settings.json") },
  {
    target: "goose",
    outputPath: join(".agents", "plugins", "rulesync", "hooks", "hooks.json"),
  },
  { target: "copilot", outputPath: join(".github", "hooks", "copilot-hooks.json") },
  { target: "copilotcli", outputPath: join(".github", "hooks", "copilotcli-hooks.json") },
  {
    target: "copilotcli-plugin",
    outputPath: join("com.github.copilot", "hooks", "hooks.json"),
  },
  { target: "factorydroid", outputPath: join(".factory", "hooks.json") },
  { target: "deepagents", outputPath: join(".deepagents", "hooks.json") },
  { target: "kiro", outputPath: join(".kiro", "agents", "default.json") },
  { target: "kiro-cli", outputPath: join(".kiro", "hooks", "rulesync.json") },
  { target: "kiro-ide", outputPath: join(".kiro", "hooks", "rulesync.json") },
  { target: "antigravity-ide", outputPath: join(".agents", "hooks.json") },
  { target: "antigravity-plugin", outputPath: "hooks.json" },
  { target: "antigravity-cli", outputPath: join(".agents", "hooks.json") },
  { target: "augmentcode", outputPath: join(".augment", "settings.json") },
  { target: "augmentcode-plugin", outputPath: join("hooks", "hooks.json") },
  { target: "bob", outputPath: join(".bob", "settings.json") },
  { target: "tabnine", outputPath: join(".tabnine", "agent", "settings.json") },
  { target: "cortexcode", outputPath: join(".cortex", "settings.json") },
  { target: "trae", outputPath: join(".trae", "hooks.json") },
  { target: "codebuddy", outputPath: join(".codebuddy", "settings.json") },
  { target: "kimchi", outputPath: join(".kimchi", "hooks.json") },
  { target: "fx", outputPath: join(".fx", "hooks.json") },
  { target: "commandcode", outputPath: join(".commandcode", "settings.json") },
  { target: "continue", outputPath: join(".continue", "settings.json") },
  { target: "lettacode", outputPath: join(".letta", "settings.json") },
  { target: "qoder", outputPath: join(".qoder", "settings.json") },
  { target: "qodercn", outputPath: join(".qoder", "settings.json") },
  { target: "gitlabduo", outputPath: join(".gitlab", "duo", "hooks.json") },
  { target: "grokbuild", outputPath: join(".grok", "hooks", "rulesync.json") },
  { target: "cline", outputPath: join(".clinerules", "hooks", "rulesync-hooks.json") },
  { target: "zcode", outputPath: join(".zcode", "config.json") },
  { target: "zero", outputPath: join(".zero", "hooks.json") },
] as const;

// Targets exercised by dedicated `it`s (bespoke per-tool serialization).
const hooksProjectStandaloneTargets = [
  "vibe",
  "vibe-plugin",
  "devin-plugin",
  "kimi-code-plugin",
  "codewhale",
  "devin",
  "reasonix",
  "crush",
  "pool",
] as const;

describe("E2E: hooks", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native hooks tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: HooksProcessor,
      testedTargets: [
        ...hooksGenerateTargets.map((e) => e.target),
        ...hooksProjectStandaloneTargets,
      ],
    });
  });

  it.each(hooksGenerateTargets)("should generate $target hooks", async ({ target, outputPath }) => {
    const testDir = getTestDir();

    const hooksContent = JSON.stringify(
      {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({ target, features: "hooks" });

    const generatedContent = await readFileContent(join(testDir, outputPath));

    if (target === "amp") {
      expect(generatedContent).toContain('amp.on("session.start"');
      expect(generatedContent).toContain('amp.on("agent.end"');
      expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");
      expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
    } else if (OPENCODE_PLUGIN_TARGETS.has(target)) {
      assertOpencodePluginHooks({ target, generatedContent });
    } else if (target === "kilo") {
      // Kilo also emits a JavaScript plugin (.kilo/plugins/rulesync-hooks.js),
      // so assert the canonical command paths survive rather than parsing JSON.
      expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");
      expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
    } else if (target === "cline") {
      // Cline resolves an executable per event; the generated file at the
      // settable path is the manifest naming the scripts rulesync owns.
      expect(JSON.parse(generatedContent).events).toEqual(["TaskStart"]);
      const script = await readFileContent(join(testDir, ".clinerules", "hooks", "TaskStart"));
      expect(script).toContain(".rulesync/hooks/session-start.sh");
      expect(script).toContain("#!/bin/bash");
      expect(
        await readFileContent(join(testDir, ".clinerules", "hooks", "TaskStart.ps1")),
      ).toContain(".rulesync/hooks/session-start.sh");
    } else if (isPiExtensionTarget(target)) {
      assertPiExtensionHooks({ target, generatedContent });
    } else {
      const parsed = JSON.parse(generatedContent);

      if (target === "claudecode") {
        // Claude Code uses PascalCase event names and $CLAUDE_PROJECT_DIR prefix
        expect(parsed.hooks).toBeDefined();
        expect(parsed.hooks.SessionStart).toBeDefined();
        expect(parsed.hooks.Stop).toBeDefined();
        expect(parsed.hooks.SessionStart[0].hooks[0].command).toContain('"$CLAUDE_PROJECT_DIR"/');
      } else if (target === "augmentcode-plugin") {
        // Auggie plugin hooks use PascalCase events, and dot-relative scripts
        // are anchored to the plugin root rather than the consumer's workspace.
        expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe(
          '"$AUGMENT_PLUGIN_ROOT"/.rulesync/hooks/session-start.sh',
        );
        expect(parsed.hooks.Stop[0].hooks[0].command).toBe(
          '"$AUGMENT_PLUGIN_ROOT"/.rulesync/hooks/audit.sh',
        );
      } else if (target === "kiro") {
        // The deprecated `kiro` alias keeps the embedded
        // .kiro/agents/default.json agent-hook format and event mapping:
        // sessionStart → agentSpawn, stop → stop.
        expect(parsed.hooks).toBeDefined();
        expect(parsed.hooks.agentSpawn).toBeDefined();
        expect(parsed.hooks.stop).toBeDefined();
        expect(parsed.hooks.agentSpawn[0].command).toBe(".rulesync/hooks/session-start.sh");
        expect(parsed.hooks.stop[0].command).toBe(".rulesync/hooks/audit.sh");
      } else if (target in hooksKeyedEventNames) {
        assertHooksKeyedEvents({ target, parsed });
      } else if (target.startsWith("antigravity-")) {
        // Antigravity nests the event map under a generated `rulesync` hook
        // name (see ANTIGRAVITY_HOOK_EVENTS in src/types/hooks.ts).
        // `SessionStart` and `Stop` are matcher-less, so their handlers sit
        // directly under the event key instead of in a `{ hooks: [...] }` group.
        // The commands run through the adapter written next to `hooks.json`,
        // from the project root (a plugin's from the plugin root).
        const scope = target === "antigravity-plugin" ? "-" : "project";
        const adapter = "node ./rulesync-antigravity-hook.mjs";
        expect(parsed.rulesync.SessionStart).toEqual([
          {
            type: "command",
            command: `${adapter} SessionStart ${scope} - - shell .rulesync/hooks/session-start.sh`,
            timeout: 35,
          },
        ]);
        expect(parsed.rulesync.Stop).toEqual([
          {
            type: "command",
            command: `${adapter} Stop ${scope} - - shell .rulesync/hooks/audit.sh`,
            timeout: 35,
          },
        ]);
        expect(
          await readFileContent(
            join(testDir, dirname(outputPath), "rulesync-antigravity-hook.mjs"),
          ),
        ).toContain("rulesync-owned: antigravity-hooks");
      } else if (target === "kiro-ide" || target === "kiro-cli") {
        // Kiro's standalone hooks format, shared by the IDE and by CLI 3.0:
        // a `{ version: "v1", hooks: [...] }` envelope with one entry per hook.
        // Canonical `sessionStart` → `SessionStart`, `stop` → `Stop`
        // (PascalCase triggers). See CANONICAL_TO_KIRO_IDE_EVENT_NAMES in
        // src/types/hooks.ts.
        expect(parsed.version).toBe("v1");
        const triggers = (parsed.hooks as Array<{ trigger: string }>).map((h) => h.trigger);
        expect(triggers).toContain("SessionStart");
        expect(triggers).toContain("Stop");
        expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/session-start.sh");
        expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/audit.sh");
      } else if (target === "gitlabduo") {
        // GitLab Duo CLI reads SessionStart, PreToolUse and SessionEnd, so `stop` (audit.sh) is
        // dropped. Dot-relative commands are anchored to $DUO_PROJECT_DIR, which
        // the CLI sets for hook processes.
        expect(Object.keys(parsed.hooks)).toEqual(["SessionStart"]);
        expect(parsed.hooks.SessionStart).toEqual([
          {
            hooks: [
              { type: "command", command: '"$DUO_PROJECT_DIR"/.rulesync/hooks/session-start.sh' },
            ],
          },
        ]);
      } else if (target === "zero") {
        // Zero reads a flat hook list; a canonical command runs through
        // `sh -c` because Zero spawns `command` without a shell. `stop` has no
        // Zero event, so audit.sh is dropped. No top-level `enabled` is
        // added, so the project layer never overrides the user layer's flag.
        expect(parsed.enabled).toBeUndefined();
        expect(parsed.hooks).toEqual([
          {
            id: "rulesync-project-sessionStart-001",
            event: "sessionStart",
            command: "sh",
            args: ["-c", ".rulesync/hooks/session-start.sh"],
            enabled: true,
          },
        ]);
      } else if (target === "zcode") {
        // ZCode nests the PascalCase event map under `hooks.events` of the
        // workspace config and states `enabled: true`; the hooks still run only
        // once each user trusts them in ZCode.
        expect(parsed.hooks.enabled).toBe(true);
        expect(parsed.hooks.events.SessionStart).toBeDefined();
        expect(parsed.hooks.events.Stop).toBeDefined();
        expect(JSON.stringify(parsed.hooks.events)).toContain(".rulesync/hooks/session-start.sh");
        expect(JSON.stringify(parsed.hooks.events)).toContain(".rulesync/hooks/audit.sh");
      } else if (target === "zcode-plugin") {
        // A ZCode plugin's hooks/hooks.json holds the PascalCase event map
        // directly under `hooks`, without the config file's `events` wrapper.
        expect(parsed.hooks.events).toBeUndefined();
        expect(JSON.stringify(parsed.hooks.SessionStart)).toContain(
          ".rulesync/hooks/session-start.sh",
        );
        expect(JSON.stringify(parsed.hooks.Stop)).toContain(".rulesync/hooks/audit.sh");
      } else if (target === "deepagents") {
        // deepagents-cli gets the Hooks v2 document: PascalCase HookEvent keys
        // over matcher groups holding string commands (no bash -c argv
        // wrapping). See CANONICAL_TO_DEEPAGENTS_EVENT_NAMES in src/types/hooks.ts.
        expect(parsed.hooks.SessionStart).toEqual([
          { hooks: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }] },
        ]);
        expect(parsed.hooks.Stop).toEqual([
          { hooks: [{ type: "command", command: ".rulesync/hooks/audit.sh" }] },
        ]);
      } else {
        // codexcli, factorydroid, goose: event-name casing/mapping
        // varies per tool, so verify the configured hook command paths are preserved.
        assertHookCommandsPreserved(parsed);
      }
    }
  });

  it("should remove .openhands/hooks.json once no OpenHands hooks remain", async () => {
    const testDir = getTestDir();
    const hooksPath = join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH);
    const outputPath = join(testDir, ".openhands", "hooks.json");

    await writeFileContent(hooksPath, JSON.stringify({ hooks: { stop: [{ command: "echo" }] } }));
    await runGenerate({ target: "openhands", features: "hooks" });
    expect(await fileExists(outputPath)).toBe(true);

    // An empty project file would still hide ~/.openhands/hooks.json, so it is
    // removed rather than rewritten as `{}`.
    await writeFileContent(
      hooksPath,
      JSON.stringify({ hooks: { preCompact: [{ command: "echo" }] } }),
    );
    await runGenerate({ target: "openhands", features: "hooks" });
    expect(await fileExists(outputPath)).toBe(false);
  });

  it("should generate hooks from hooks.jsonc (preferred over hooks.json)", async () => {
    const testDir = getTestDir();

    // The stale .json variant must lose to the .jsonc variant.
    await writeFileContent(
      join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({ hooks: { sessionStart: [{ command: "echo stale" }] } }),
    );
    await writeFileContent(
      join(testDir, ".rulesync", "hooks.jsonc"),
      `{
        "hooks": {
          // JSONC source with comments and trailing commas
          "sessionStart": [{ "command": "echo from-jsonc", }],
        },
      }`,
    );

    await runGenerate({ target: "claudecode", features: "hooks" });

    const generatedContent = await readFileContent(join(testDir, ".claude", "settings.json"));
    expect(generatedContent).toContain("echo from-jsonc");
    expect(generatedContent).not.toContain("echo stale");
    expect(Object.keys(JSON.parse(generatedContent))[0]).toBe("$schema");
    expect(JSON.parse(generatedContent).$schema).toBe(CLAUDECODE_SETTINGS_SCHEMA_URL);
  });

  it("should round-trip the legacy Kiro agent-config hook cache TTL", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        hooks: {
          beforeSubmitPrompt: [{ command: "echo context", cacheTtl: 60 }],
        },
      }),
    );

    // `cache_ttl_seconds` belongs to the embedded agent-config format, which
    // only the deprecated `kiro` alias still writes.
    await runGenerate({ target: "kiro", features: "hooks" });

    const generatedPath = join(testDir, ".kiro", "agents", "default.json");
    const generated = JSON.parse(await readFileContent(generatedPath));
    expect(generated.hooks.userPromptSubmit[0].cache_ttl_seconds).toBe(60);

    await runImport({ target: "kiro", features: "hooks" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks.beforeSubmitPrompt[0].cacheTtl).toBe(60);
  });

  it("should write one consistent Kiro hooks file whichever standalone target runs last", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        hooks: {
          sessionStart: [{ command: "echo shared" }],
        },
        // Both standalone targets write `.kiro/hooks/rulesync.json`, so they
        // read this one shared block instead of per-target blocks.
        kiro: {
          hooks: {
            PostFileSave: [{ command: "echo saved" }],
          },
        },
      }),
    );

    const generatedPath = join(testDir, ".kiro", "hooks", "rulesync.json");

    await runGenerate({ target: "kiro-ide", features: "hooks" });
    const afterIde = await readFileContent(generatedPath);

    await runGenerate({ target: "kiro-cli", features: "hooks" });
    const afterCli = await readFileContent(generatedPath);

    expect(afterCli).toBe(afterIde);
    const triggers = (JSON.parse(afterCli).hooks as Array<{ trigger: string }>).map(
      (entry) => entry.trigger,
    );
    expect(triggers).toEqual(expect.arrayContaining(["SessionStart", "PostFileSave"]));

    // The deprecated `kiro` alias reads the same block but writes the embedded
    // agent-config format, which does not define `PostFileSave`, so the trigger
    // must not leak into it.
    await runGenerate({ target: "kiro", features: "hooks" });
    const agentConfig = JSON.parse(
      await readFileContent(join(testDir, ".kiro", "agents", "default.json")),
    );
    expect(agentConfig.hooks.agentSpawn).toBeDefined();
    expect(agentConfig.hooks.PostFileSave).toBeUndefined();
  });

  it("should map canonical stop/subagentStop to copilot agentStop/subagentStop", async () => {
    const testDir = getTestDir();

    const hooksContent = JSON.stringify(
      {
        version: 1,
        hooks: {
          stop: [{ command: ".rulesync/hooks/agent-stop.sh" }],
          subagentStop: [{ command: ".rulesync/hooks/subagent-stop.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({ target: "copilot", features: "hooks" });

    const generatedContent = await readFileContent(
      join(testDir, ".github", "hooks", "copilot-hooks.json"),
    );
    const parsed = JSON.parse(generatedContent);
    // Canonical `stop` → `agentStop`, `subagentStop` → `subagentStop`.
    expect(parsed.hooks.agentStop).toBeDefined();
    expect(JSON.stringify(parsed.hooks.agentStop)).toContain(".rulesync/hooks/agent-stop.sh");
    expect(parsed.hooks.subagentStop).toBeDefined();
    expect(JSON.stringify(parsed.hooks.subagentStop)).toContain(".rulesync/hooks/subagent-stop.sh");
  });

  it("should generate vibe hooks into .vibe/hooks.toml without touching config.toml", async () => {
    const testDir = getTestDir();

    // Vibe supports pre_tool/post_tool/post_agent (← preToolUse/
    // postToolUse/stop) and, since v3.1, session_start and the other lifecycle
    // types. It emits a flat `[[hooks]]` TOML array, not JSON.
    const hooksContent = JSON.stringify(
      {
        version: 1,
        hooks: {
          preToolUse: [{ command: ".rulesync/hooks/audit.sh", matcher: "bash" }],
          stop: [{ command: ".rulesync/hooks/session-start.sh" }],
          sessionStart: [{ command: ".rulesync/hooks/on-start.sh", matcher: "startup" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({ target: "vibe", features: "hooks" });

    const generatedContent = await readFileContent(join(testDir, ".vibe", "hooks.toml"));
    // Snake_case event types and the matcher mapped to `match`.
    expect(generatedContent).toContain('type = "pre_tool"');
    expect(generatedContent).toContain('type = "post_agent"');
    expect(generatedContent).toContain('type = "session_start"');
    expect(generatedContent).toContain('match = "startup"');
    // A canonical shell matcher also catches background commands.
    expect(generatedContent).toContain('match = "re:bash|process_start"');
    expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
    expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");

    // v2.21.0 removed the experimental gate, so hooks generation writes no
    // auxiliary .vibe/config.toml at all.
    expect(await fileExists(join(testDir, ".vibe", "config.toml"))).toBe(false);
  });

  it("should import vibe hooks from .vibe/hooks.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".vibe", "hooks.toml"),
      [
        "[[hooks]]",
        'name = "deny-rm-rf"',
        'type = "pre_tool"',
        'match = "bash"',
        'command = "echo audit"',
        "",
      ].join("\n"),
    );

    await runImport({ target: "vibe", features: "hooks" });

    const importedContent = await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH));
    expect(importedContent).toContain("preToolUse");
    expect(importedContent).toContain("echo audit");
  });

  it("should generate vibe-plugin hooks into ai.mistral.vibe/hooks.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ command: "./scripts/audit.sh", matcher: "bash" }] },
      }),
    );

    await runGenerate({ target: "vibe-plugin", features: "hooks" });

    // Same `[[hooks]]` array as `.vibe/hooks.toml`; Vibe runs plugin hooks in
    // the plugin root, so the relative command is kept as written.
    const generatedContent = await readFileContent(join(testDir, "ai.mistral.vibe", "hooks.toml"));
    expect(generatedContent).toContain('type = "pre_tool"');
    expect(generatedContent).toContain('command = "./scripts/audit.sh"');
    expect(await fileExists(join(testDir, ".vibe", "hooks.toml"))).toBe(false);
  });

  it("should generate devin-plugin hooks into the plugin-root hooks.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ command: "./scripts/audit.sh", matcher: "exec" }] },
      }),
    );

    await runGenerate({ target: "devin-plugin", features: "hooks" });

    // Same bare event map as `.devin/hooks.v1.json`, at the plugin root, with
    // the relative command anchored to the plugin install directory.
    const parsed = JSON.parse(await readFileContent(join(testDir, "hooks.json")));
    expect(parsed).toEqual({
      PreToolUse: [
        {
          matcher: "exec",
          hooks: [{ type: "command", command: '"${DEVIN_PLUGIN_ROOT:?}"/scripts/audit.sh' }],
        },
      ],
    });
    expect(await fileExists(join(testDir, ".devin", "hooks.v1.json"))).toBe(false);

    await removeFile(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH));
    await runImport({ target: "devin-plugin", features: "hooks" });

    const importedContent = await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH));
    expect(importedContent).toContain("preToolUse");
    expect(importedContent).toContain("./scripts/audit.sh");
    expect(importedContent).not.toContain("DEVIN_PLUGIN_ROOT");
  });

  it.each([
    {
      target: "cursor",
      // As Rulesync prints it, with `/` on every platform.
      file: ".cursor/hooks.json",
      content: {
        version: 1,
        hooks: { preToolUse: [{ command: "echo guard", failClosed: "true" }] },
      },
    },
    {
      target: "devin",
      file: ".devin/hooks.v1.json",
      content: {
        PreToolUse: [
          {
            matcher: "exec",
            hooks: [{ type: "command", command: "echo guard", fail_closed: "true" }],
          },
        ],
      },
    },
  ])(
    "should refuse to import a $target hook whose fail-closed flag is not a boolean, naming its file",
    async ({ target, file, content }) => {
      const testDir = getTestDir();
      await writeFileContent(join(testDir, file), JSON.stringify(content));

      await expect(
        runImport({ target, features: "hooks", env: { NODE_ENV: "e2e" } }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          `Invalid hooks in ${file}: the "failClosed" of a "preToolUse" hook is not a boolean. Set it to true or false`,
        ),
      });
      expect(await fileExists(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH))).toBe(false);
    },
  );

  it("should generate kimi-code-plugin hooks into the kimi.plugin.json manifest", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ command: "./scripts/audit.sh", matcher: "Bash" }] },
      }),
    );
    await writeFileContent(
      join(testDir, "kimi.plugin.json"),
      JSON.stringify({ name: "review-tools", skills: "./skills/" }),
    );

    await runGenerate({ target: "kimi-code-plugin", features: "hooks" });

    // Kimi runs plugin hooks from the plugin root, so the command stays as is,
    // and the rest of the hand-written manifest is kept.
    expect(JSON.parse(await readFileContent(join(testDir, "kimi.plugin.json")))).toEqual({
      name: "review-tools",
      skills: "./skills/",
      hooks: [{ event: "PreToolUse", command: "./scripts/audit.sh", matcher: "Bash" }],
    });
    expect(await fileExists(join(testDir, ".kimi-code"))).toBe(false);

    await removeFile(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH));
    await runImport({ target: "kimi-code-plugin", features: "hooks" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks).toEqual({
      preToolUse: [{ type: "command", command: "./scripts/audit.sh", matcher: "Bash" }],
    });
  });

  it("should generate codewhale hooks into .codewhale/hooks.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: {
          sessionStart: [{ command: ".rulesync/hooks/session-start.sh" }],
          preToolUse: [{ command: ".rulesync/hooks/audit.sh", matcher: "exec_shell", timeout: 10 }],
        },
      }),
    );

    await runGenerate({ target: "codewhale", features: "hooks" });

    const parsed = smolToml.parse(await readFileContent(join(testDir, ".codewhale", "hooks.toml")));
    // Top-level `[[hooks]]` entries with snake_case events; the matcher
    // becomes a `tool_name` condition.
    expect(parsed.hooks).toEqual([
      { event: "session_start", command: ".rulesync/hooks/session-start.sh" },
      {
        event: "tool_call_before",
        command: ".rulesync/hooks/audit.sh",
        condition: { type: "tool_name", name: "exec_shell" },
        timeout_secs: 10,
      },
    ]);
  });

  it("should import codewhale hooks from .codewhale/hooks.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".codewhale", "hooks.toml"),
      [
        "[[hooks]]",
        'event = "tool_call_before"',
        'command = "echo audit"',
        'condition = { type = "tool_name", name = "exec_shell" }',
        "",
      ].join("\n"),
    );

    await runImport({ target: "codewhale", features: "hooks" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks.preToolUse).toEqual([
      { type: "command", command: "echo audit", matcher: "exec_shell" },
    ]);
  });

  it("should generate crush hooks into the hooks block of crush.json", async () => {
    const testDir = getTestDir();

    // Crush spells `stop` as `TurnEnd` and rejects a matcher on a non-tool
    // event, so the matcher on sessionStart must be dropped.
    const hooksContent = JSON.stringify(
      {
        version: 1,
        hooks: {
          preToolUse: [{ command: ".rulesync/hooks/audit.sh", matcher: "bash", timeout: 5 }],
          postToolUse: [{ command: ".rulesync/hooks/after.sh", matcher: "edit" }],
          sessionStart: [{ command: ".rulesync/hooks/on-start.sh", matcher: "startup" }],
          stop: [{ command: ".rulesync/hooks/on-stop.sh" }],
          subagentStop: [{ command: ".rulesync/hooks/on-subagent-stop.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);
    // Unrelated top-level keys of the shared config file must survive.
    await writeFileContent(
      join(testDir, "crush.json"),
      JSON.stringify({ options: { debug: true } }, null, 2),
    );

    await runGenerate({ target: "crush", features: "hooks" });

    const parsed = JSON.parse(await readFileContent(join(testDir, "crush.json")));
    expect(parsed.hooks).toEqual({
      PreToolUse: [{ matcher: "bash", command: ".rulesync/hooks/audit.sh", timeout: 5 }],
      PostToolUse: [{ matcher: "edit", command: ".rulesync/hooks/after.sh" }],
      SessionStart: [{ command: ".rulesync/hooks/on-start.sh" }],
      TurnEnd: [{ command: ".rulesync/hooks/on-stop.sh" }],
    });
    expect(parsed.options).toEqual({ debug: true });
  });

  it("should import crush hooks from crush.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "crush.json"),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [{ matcher: "bash|edit", command: "echo audit" }],
            TurnEnd: [{ command: "echo done" }],
            PermissionResult: [{ command: "echo result" }],
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "crush", features: "hooks" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks.preToolUse).toEqual([
      { type: "command", matcher: "bash|edit", command: "echo audit" },
    ]);
    expect(imported.hooks.stop).toEqual([{ type: "command", command: "echo done" }]);
    expect(imported.crush.hooks).toEqual({
      PermissionResult: [{ type: "command", command: "echo result" }],
    });
  });

  it("should generate pool hooks into the hooks block of .poolside/settings.yaml", async () => {
    const testDir = getTestDir();

    const hooksContent = JSON.stringify(
      {
        version: 1,
        hooks: {
          preToolUse: [
            { name: "audit", command: ".poolside/hooks/audit.sh", matcher: "shell", timeout: 5 },
          ],
          stop: [{ command: ".poolside/hooks/on-stop.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);
    // Unrelated top-level keys and the non-event siblings of the hooks block
    // of the shared settings file must survive.
    await writeFileContent(
      join(testDir, ".poolside", "settings.yaml"),
      "pool:\n  model: gpt\nhooks:\n  stop_hook_max_continuations: 2\n",
    );

    await runGenerate({ target: "pool", features: "hooks" });

    const parsed = load(await readFileContent(join(testDir, ".poolside", "settings.yaml")));
    expect(parsed).toEqual({
      pool: { model: "gpt" },
      hooks: {
        stop_hook_max_continuations: 2,
        PreToolUse: [
          { name: "audit", matcher: "shell", command: ".poolside/hooks/audit.sh", timeout: 5 },
        ],
        Stop: [{ matcher: "*", command: ".poolside/hooks/on-stop.sh" }],
      },
    });
  });

  it("should import pool hooks from .poolside/settings.yaml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".poolside", "settings.yaml"),
      [
        "hooks:",
        "  PreToolUse:",
        "    - matcher: shell|edit",
        "      command: echo audit",
        "  UserPromptSubmit:",
        "    - matcher: '*'",
        "      command: echo prompt",
        "",
      ].join("\n"),
    );

    await runImport({ target: "pool", features: "hooks" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks.preToolUse).toEqual([
      { type: "command", matcher: "shell|edit", command: "echo audit" },
    ]);
    expect(imported.hooks.beforeSubmitPrompt).toEqual([
      { type: "command", command: "echo prompt" },
    ]);
  });

  it("should round-trip qoder QueryEnd and group sequential/async through import and generate", async () => {
    const testDir = getTestDir();

    // QueryEnd's matcher is the request's final reason; a group's `sequential`
    // and `async` are read onto its hooks and written back on the group.
    const qoderHooks = {
      QueryEnd: [{ matcher: "error", hooks: [{ type: "command", command: "echo failed" }] }],
      PreToolUse: [
        {
          sequential: true,
          matcher: "Bash",
          hooks: [
            { type: "command", command: "echo first" },
            { type: "command", command: "echo second" },
          ],
        },
        {
          async: true,
          matcher: "Bash",
          hooks: [{ type: "http", url: "https://example.com/audit" }],
        },
      ],
    };
    await writeFileContent(
      join(testDir, ".qoder", "settings.json"),
      JSON.stringify({ hooks: qoderHooks }, null, 2),
    );

    await runImport({ target: "qoder", features: "hooks" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks.queryEnd).toEqual([
      { type: "command", command: "echo failed", matcher: "error" },
    ]);
    expect(imported.hooks.preToolUse).toEqual([
      { type: "command", command: "echo first", sequential: true, matcher: "Bash" },
      { type: "command", command: "echo second", sequential: true, matcher: "Bash" },
      { type: "http", url: "https://example.com/audit", async: true, matcher: "Bash" },
    ]);
    expect(imported.qoder).toBeUndefined();

    await removeFile(join(testDir, ".qoder", "settings.json"));
    const { stdout, stderr } = await runGenerate({ target: "qoder", features: "hooks" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".qoder", "settings.json")));
    expect(generated.hooks).toEqual(qoderHooks);
    expect(`${stdout}${stderr}`).not.toContain("Skipped matcher hook(s)");
  });

  it("should generate devin hooks", async () => {
    const testDir = getTestDir();

    // Devin Local uses Claude-style lifecycle events. The standalone
    // .devin/hooks.v1.json holds the event map directly (no wrapper key).
    const hooksContent = JSON.stringify(
      {
        version: 1,
        hooks: {
          preToolUse: [{ matcher: "exec", command: ".rulesync/hooks/pre-run.sh" }],
          stop: [{ command: ".rulesync/hooks/on-stop.sh" }],
          // Devin-only event (CLI v3000.17.16).
          sessionTitle: [{ command: ".rulesync/hooks/title.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({ target: "devin", features: "hooks" });

    const generatedContent = await readFileContent(join(testDir, ".devin", "hooks.v1.json"));
    const parsed = JSON.parse(generatedContent);
    // Events live at the top level (no "hooks" wrapper key).
    expect(parsed.hooks).toBeUndefined();
    expect(parsed.PreToolUse).toBeDefined();
    expect(parsed.Stop).toBeDefined();
    expect(JSON.stringify(parsed)).toContain(".rulesync/hooks/pre-run.sh");
    expect(JSON.stringify(parsed)).toContain(".rulesync/hooks/on-stop.sh");
    expect(parsed.SessionTitle).toEqual([
      { hooks: [{ type: "command", command: ".rulesync/hooks/title.sh" }] },
    ]);
  });

  it("should generate reasonix hooks (.reasonix/settings.json, flat per-event arrays)", async () => {
    const testDir = getTestDir();

    // Reasonix maps thirteen events; sessionStart ⇄ SessionStart,
    // postModelInvocation ⇄ PostLLMCall, notification ⇄ Notification, and
    // preCompact ⇄ PreCompact are among them, while beforeReadFile has no mapped
    // Reasonix equivalent in rulesync's scoped surface and is dropped.
    const hooksContent = JSON.stringify(
      {
        version: 1,
        hooks: {
          preToolUse: [{ command: ".rulesync/hooks/pre-tool.sh", matcher: "bash", timeout: 5 }],
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
          sessionStart: [{ command: ".rulesync/hooks/session-start.sh" }],
          postModelInvocation: [{ command: ".rulesync/hooks/post-llm.sh" }],
          notification: [{ command: ".rulesync/hooks/notify.sh" }],
          preCompact: [{ command: ".rulesync/hooks/pre-compact.sh" }],
          beforeReadFile: [{ command: ".rulesync/hooks/read.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({ target: "reasonix", features: "hooks" });

    const generatedContent = await readFileContent(join(testDir, ".reasonix", "settings.json"));
    const parsed = JSON.parse(generatedContent);
    // Flat array of hook objects per event, no matcher-group wrapper.
    expect(parsed.hooks.PreToolUse).toEqual([
      { match: "bash", command: ".rulesync/hooks/pre-tool.sh", timeout: 5000 },
    ]);
    expect(parsed.hooks.Stop).toEqual([{ command: ".rulesync/hooks/audit.sh" }]);
    expect(parsed.hooks.SessionStart).toEqual([{ command: ".rulesync/hooks/session-start.sh" }]);
    expect(parsed.hooks.PostLLMCall).toEqual([{ command: ".rulesync/hooks/post-llm.sh" }]);
    expect(parsed.hooks.Notification).toEqual([{ command: ".rulesync/hooks/notify.sh" }]);
    expect(parsed.hooks.PreCompact).toEqual([{ command: ".rulesync/hooks/pre-compact.sh" }]);
    expect(parsed.hooks.BeforeReadFile).toBeUndefined();
  });

  it("should import reasonix hooks from .reasonix/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".reasonix", "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ match: "bash", command: "echo audit", timeout: 5000 }],
          Stop: [{ command: "echo done" }],
        },
      }),
    );

    await runImport({ target: "reasonix", features: "hooks" });

    const importedContent = await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH));
    const parsed = JSON.parse(importedContent);
    expect(parsed.hooks.preToolUse[0].command).toBe("echo audit");
    expect(parsed.hooks.preToolUse[0].matcher).toBe("bash");
    expect(parsed.hooks.preToolUse[0].timeout).toBe(5);
    expect(parsed.hooks.stop[0].command).toBe("echo done");
  });

  it.each([
    // claudecode, kiro use shared config files (isDeletable=false) — excluded.
    // factorydroid now writes a dedicated .factory/hooks.json (isDeletable=true).
    { target: "cursor", orphanPath: join(".cursor", "hooks.json") },
    { target: "mimocode", orphanPath: join(".mimocode", "plugins", "rulesync-hooks.js") },
    { target: "opencode", orphanPath: join(".opencode", "plugins", "rulesync-hooks.js") },
    { target: "opencodev1", orphanPath: join(".opencode", "plugins", "rulesync-hooks.js") },
    { target: "pi", orphanPath: join(".pi", "extensions", "rulesync-hooks.ts") },
    { target: "omp", orphanPath: join(".omp", "extensions", "rulesync-hooks.ts") },
    { target: "codexcli", orphanPath: join(".codex", "hooks.json") },
    { target: "openbitfun", orphanPath: join(".openbitfun", "config", "hooks.json") },
    { target: "openhands", orphanPath: join(".openhands", "hooks.json") },
    { target: "copilot", orphanPath: join(".github", "hooks", "copilot-hooks.json") },
    { target: "factorydroid", orphanPath: join(".factory", "hooks.json") },
    { target: "gitlabduo", orphanPath: join(".gitlab", "duo", "hooks.json") },
  ])(
    "should fail in check mode when delete would remove an orphan $target hooks file",
    async ({ target, orphanPath }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
      await writeFileContent(join(testDir, orphanPath), "# orphan\n");

      await expect(
        runGenerate({
          target,
          features: "hooks",
          deleteFiles: true,
          check: true,
          env: { NODE_ENV: "e2e" },
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          "Files are not up to date. Run 'rulesync generate' to update.",
        ),
      });

      expect(await readFileContent(join(testDir, orphanPath))).toBe("# orphan\n");
    },
  );

  it("should succeed in check mode when a claudecode hooks file is non-deletable", async () => {
    const testDir = getTestDir();

    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(
      join(testDir, ".claude", "settings.json"),
      JSON.stringify(
        {
          hooks: {
            SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "echo hi" }] }],
          },
          theme: "dark",
        },
        null,
        2,
      ),
    );

    const { stdout } = await runGenerate({
      target: "claudecode",
      features: "hooks",
      deleteFiles: true,
      check: true,
      env: { NODE_ENV: "e2e" },
    });

    expect(stdout).toContain("All files are up to date.");
  });
});

describe("E2E: hooks (import)", () => {
  const { getTestDir } = useTestDirectory();

  it.each([
    {
      target: "claudecode",
      sourcePath: join(".claude", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { matcher: "", hooks: [{ type: "command", command: "echo session started" }] },
          ],
        },
      },
    },
    {
      target: "cursor",
      sourcePath: join(".cursor", "hooks.json"),
      sourceContent: {
        hooks: {
          sessionStart: [
            { matcher: "", hooks: [{ type: "command", command: "echo session started" }] },
          ],
        },
      },
    },
    {
      // The tool reads only its PascalCase event names; a camelCase key is
      // ignored there and skipped on import.
      target: "codexcli",
      sourcePath: join(".codex", "hooks.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { matcher: "", hooks: [{ type: "command", command: "echo session started" }] },
          ],
        },
      },
    },
    {
      target: "openbitfun",
      sourcePath: join(".openbitfun", "config", "hooks.json"),
      sourceContent: {
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo session started" }] }],
        },
      },
    },
    {
      target: "openhands",
      sourcePath: join(".openhands", "hooks.json"),
      sourceContent: {
        session_start: [{ hooks: [{ type: "command", command: "echo session started" }] }],
      },
    },
    {
      target: "copilot",
      sourcePath: join(".github", "hooks", "copilot-hooks.json"),
      // Copilot uses a flat entry schema: { type, bash, powershell, timeoutSec }
      // rather than the canonical { matcher, hooks: [...] } shape.
      sourceContent: {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", bash: "echo session started" }],
        },
      },
    },
    {
      // The tool reads only its PascalCase event names; a camelCase key is
      // ignored there and skipped on import.
      target: "factorydroid",
      sourcePath: join(".factory", "hooks.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { matcher: "", hooks: [{ type: "command", command: "echo session started" }] },
          ],
        },
      },
    },
    {
      target: "kiro",
      sourcePath: join(".kiro", "agents", "default.json"),
      sourceContent: {
        hooks: {
          agentSpawn: [{ command: "echo session started" }],
        },
      },
    },
    {
      // Antigravity nests the event → matcher-entry map under a named hook, so
      // the imported canonical config exposes `preToolUse` rather than
      // `sessionStart`. The IDE fixture uses the documented named-hook wrapper.
      target: "antigravity-ide",
      sourcePath: join(".agents", "hooks.json"),
      sourceContent: {
        rulesync: {
          PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: "echo pre tool" }] }],
        },
      },
      expectedEvent: "preToolUse",
    },
    {
      // The CLI fixture uses the legacy flat shape, which still imports.
      target: "antigravity-cli",
      sourcePath: join(".agents", "hooks.json"),
      sourceContent: {
        PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: "echo pre tool" }] }],
      },
      expectedEvent: "preToolUse",
    },
    {
      // Devin Local's standalone .devin/hooks.v1.json holds the Claude-style
      // event map directly (no wrapper key). PreToolUse round-trips to the
      // canonical `preToolUse` event.
      target: "devin",
      sourcePath: join(".devin", "hooks.v1.json"),
      sourceContent: {
        PreToolUse: [{ matcher: "exec", hooks: [{ type: "command", command: "echo pre tool" }] }],
      },
      expectedEvent: "preToolUse",
    },
    {
      // AugmentCode stores hooks under the `hooks` key of the shared settings
      // file using Claude-style PascalCase event names; SessionStart round-trips
      // to the canonical `sessionStart` event.
      target: "augmentcode",
      sourcePath: join(".augment", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo session started" }] }],
        },
      },
    },
    {
      // IBM Bob stores hooks under the top-level `hooks` key of .bob/settings.json
      // using Claude-style PascalCase event names; SessionStart round-trips to
      // the canonical `sessionStart` event.
      target: "bob",
      sourcePath: join(".bob", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo session started" }] }],
        },
      },
    },
    {
      // Tabnine CLI stores hooks under the `hooks` key of
      // .tabnine/agent/settings.json using PascalCase event names;
      // SessionStart round-trips to the canonical `sessionStart` event.
      target: "tabnine",
      sourcePath: join(".tabnine", "agent", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo session started", timeout: 30000 }] },
          ],
        },
      },
    },
    {
      // Snowflake Cortex Code stores hooks under the `hooks` key of
      // .cortex/settings.json using PascalCase event names; SessionStart
      // round-trips to the canonical `sessionStart` event.
      target: "cortexcode",
      sourcePath: join(".cortex", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo session started", timeout: 30 }] },
          ],
        },
      },
    },
    {
      // TRAE stores hooks under the `hooks` key of .trae/hooks.json using
      // PascalCase event names.
      target: "trae",
      sourcePath: join(".trae", "hooks.json"),
      sourceContent: {
        version: 1,
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo session started", timeout: 30 }] },
          ],
        },
      },
    },
    {
      // CodeBuddy Code stores hooks under the `hooks` key of
      // .codebuddy/settings.json using Claude-style PascalCase event names;
      // SessionStart round-trips to the canonical `sessionStart` event.
      target: "codebuddy",
      sourcePath: join(".codebuddy", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo session started", timeout: 30 }] },
          ],
        },
      },
    },
    {
      // Kimchi reads Claude-style PascalCase events from the `hooks` key of
      // .kimchi/hooks.json.
      target: "kimchi",
      sourcePath: join(".kimchi", "hooks.json"),
      sourceContent: {
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo session started" }] }],
        },
      },
    },
    {
      // fx reads Claude-style PascalCase events from the `hooks` key of
      // .fx/hooks.json; SessionStart round-trips to the canonical event.
      target: "fx",
      sourcePath: join(".fx", "hooks.json"),
      sourceContent: {
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo session started" }] }],
        },
      },
    },
    {
      // Command Code stores hooks under the `hooks` key of
      // .commandcode/settings.json using Claude-style PascalCase event names;
      // SessionStart round-trips to the canonical `sessionStart` event.
      target: "commandcode",
      sourcePath: join(".commandcode", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo session started", timeout: 30 }] },
          ],
        },
      },
    },
    {
      // Continue stores hooks under the `hooks` key of .continue/settings.json
      // using Claude-style PascalCase event names; SessionStart round-trips to
      // the canonical `sessionStart` event.
      target: "continue",
      sourcePath: join(".continue", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo session started", timeout: 30 }] },
          ],
        },
      },
    },
    {
      // Letta Code stores hooks under the `hooks` key of .letta/settings.json
      // using Claude-style PascalCase event names and millisecond timeouts;
      // SessionStart round-trips to the canonical `sessionStart` event.
      target: "lettacode",
      sourcePath: join(".letta", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo session started", timeout: 30000 }] },
          ],
        },
      },
    },
    {
      // Qoder stores hooks under the `hooks` key of .qoder/settings.json using
      // Claude-style PascalCase event names and second timeouts; SessionStart
      // round-trips to the canonical `sessionStart` event.
      target: "qoder",
      sourcePath: join(".qoder", "settings.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo session started", timeout: 30 }] },
          ],
        },
      },
    },
    {
      // deepagents-cli uses the Hooks v2 document (PascalCase HookEvent keys
      // over matcher groups); SessionStart round-trips to canonical `sessionStart`.
      target: "deepagents",
      sourcePath: join(".deepagents", "hooks.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { matcher: "", hooks: [{ type: "command", command: "echo session started" }] },
          ],
        },
      },
    },
    {
      // Goose reads `.agents/plugins/<name>/hooks/hooks.json` with Claude-style
      // PascalCase event names; SessionStart round-trips to canonical `sessionStart`.
      target: "goose",
      sourcePath: join(".agents", "plugins", "rulesync", "hooks", "hooks.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            { matcher: "", hooks: [{ type: "command", command: "echo session started" }] },
          ],
        },
      },
    },
    {
      // Auggie plugin bundles ship hooks in `hooks/hooks.json` with PascalCase
      // events; the documented `${AUGMENT_PLUGIN_ROOT}` prefix is stripped.
      target: "augmentcode-plugin",
      sourcePath: join("hooks", "hooks.json"),
      sourceContent: {
        hooks: {
          SessionStart: [
            {
              hooks: [{ type: "command", command: "${AUGMENT_PLUGIN_ROOT}/hooks/start.sh" }],
            },
          ],
        },
      },
    },
    {
      // ZCode nests PascalCase events under `hooks.events` of the workspace
      // config, beside its MCP servers.
      target: "zcode",
      sourcePath: join(".zcode", "config.json"),
      sourceContent: {
        mcp: { servers: {} },
        hooks: {
          enabled: true,
          events: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo session started" }] }],
          },
        },
      },
    },
    {
      // Zero's flat list: rulesync's `sh -c` wrapper is unwrapped on import.
      target: "zero",
      sourcePath: join(".zero", "hooks.json"),
      sourceContent: {
        enabled: true,
        hooks: [
          {
            id: "log-session",
            event: "sessionStart",
            command: "sh",
            args: ["-c", "echo session started"],
          },
        ],
      },
    },
  ])(
    "should import $target hooks",
    async ({ target, sourcePath, sourceContent, expectedEvent }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, sourcePath), JSON.stringify(sourceContent, null, 2));

      await runImport({ target, features: "hooks" });

      const importedContent = await readFileContent(
        join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      );
      expect(importedContent).toContain(expectedEvent ?? "sessionStart");
    },
  );
});

const hooksGlobalTargets = [
  { target: "amp", outputPath: join(".config", "amp", "plugins", "rulesync-hooks.ts") },
  { target: "claudecode", outputPath: join(".claude", "settings.json") },
  { target: "codexcli", outputPath: join(".codex", "hooks.json") },
  { target: "openbitfun", outputPath: join(openbitfunGlobalConfigDir(), "hooks.json") },
  { target: "openhands", outputPath: join(".openhands", "hooks.json") },
  { target: "qwencode", outputPath: join(".qwen", "settings.json") },
  {
    target: "goose",
    outputPath: join(".agents", "plugins", "rulesync", "hooks", "hooks.json"),
  },
  { target: "mimocode", outputPath: join(".config", "mimocode", "plugins", "rulesync-hooks.js") },
  { target: "opencode", outputPath: join(".config", "opencode", "plugins", "rulesync-hooks.js") },
  {
    target: "opencodev1",
    outputPath: join(".config", "opencode", "plugins", "rulesync-hooks.js"),
  },
  { target: "kilo", outputPath: join(".config", "kilo", "plugins", "rulesync-hooks.js") },
  { target: "pi", outputPath: join(".pi", "agent", "extensions", "rulesync-hooks.ts") },
  { target: "omp", outputPath: join(".omp", "agent", "extensions", "rulesync-hooks.ts") },
  {
    target: "gajaecode",
    outputPath: join(".gjc", "agent", "extensions", "rulesync-hooks.ts"),
  },
  { target: "dsh", outputPath: join(".dsh", "plugins", "rulesync-hooks.mjs") },
  { target: "factorydroid", outputPath: join(".factory", "hooks.json") },
  { target: "deepagents", outputPath: join(".deepagents", "hooks.json") },
  { target: "deepcode", outputPath: join(".deepcode", "hooks.json") },
  { target: "junie", outputPath: join(".junie", "config.json") },
  { target: "cursor", outputPath: join(".cursor", "hooks.json") },
  { target: "copilot", outputPath: join(".copilot", "hooks", "copilot-ide-hooks.json") },
  { target: "copilotcli", outputPath: join(".copilot", "hooks", "copilot-hooks.json") },
  { target: "antigravity-ide", outputPath: join(".gemini", "config", "hooks.json") },
  { target: "antigravity-cli", outputPath: join(".gemini", "config", "hooks.json") },
  { target: "augmentcode", outputPath: join(".augment", "settings.json") },
  { target: "bob", outputPath: join(".bob", "settings", "settings.json") },
  { target: "tabnine", outputPath: join(".tabnine", "agent", "settings.json") },
  { target: "cortexcode", outputPath: join(".snowflake", "cortex", "hooks.json") },
  { target: "trae", outputPath: join(".trae", "hooks.json") },
  { target: "codebuddy", outputPath: join(".codebuddy", "settings.json") },
  { target: "freehand", outputPath: join(".freehand", "config.json") },
  { target: "fx", outputPath: join(".fx", "hooks.json") },
  { target: "commandcode", outputPath: join(".commandcode", "settings.json") },
  { target: "continue", outputPath: join(".continue", "settings.json") },
  { target: "lettacode", outputPath: join(".letta", "settings.json") },
  { target: "qoder", outputPath: join(".qoder", "settings.json") },
  { target: "qodercn", outputPath: join(".qoder-cn", "settings.json") },
  { target: "kiro-ide", outputPath: join(".kiro", "hooks", "rulesync.json") },
  { target: "kiro-cli", outputPath: join(".kiro", "hooks", "rulesync.json") },
  { target: "gitlabduo", outputPath: join(".gitlab", "duo", "hooks.json") },
  { target: "grokbuild", outputPath: join(".grok", "hooks", "rulesync.json") },
  { target: "cline", outputPath: join("Documents", "Cline", "Hooks", "rulesync-hooks.json") },
  { target: "zcode", outputPath: join(".zcode", "cli", "config.json") },
  { target: "zero", outputPath: join(zeroGlobalConfigDir(), "hooks.json") },
] as const;

// Global targets exercised by dedicated `it`s (bespoke per-tool serialization).
// As with the project-scope list, the completeness check only enforces that this
// enumeration matches the processor's declared set — not that a matching `it`
// exists for each name; keep it in sync with the actual `it`s by hand.
const hooksGlobalStandaloneTargets = [
  "codebuff",
  "crush",
  "codewhale",
  "devin",
  "vibe",
  "hermesagent",
  "jcode",
  "kimi-code",
  "reasonix",
  "pool",
] as const;

describe("E2E: hooks (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("global matrix must cover every native global hooks tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: HooksProcessor,
      testedTargets: [...hooksGlobalTargets.map((e) => e.target), ...hooksGlobalStandaloneTargets],
      global: true,
    });
  });

  it.each(hooksGlobalTargets)(
    "should generate $target hooks in home directory",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const hooksContent = JSON.stringify(
        {
          version: 1,
          root: true,
          hooks: {
            sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
            stop: [{ command: ".rulesync/hooks/audit.sh" }],
          },
        },
        null,
        2,
      );
      await writeFileContent(join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

      await runGenerate({
        target,
        features: "hooks",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      if (target === "amp") {
        expect(generatedContent).toContain('amp.on("session.start"');
        expect(generatedContent).toContain('amp.on("agent.end"');
        expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");
        expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
      } else if (OPENCODE_PLUGIN_TARGETS.has(target)) {
        assertOpencodePluginHooks({ target, generatedContent });
      } else if (target === "cline") {
        expect(JSON.parse(generatedContent).events).toEqual(["TaskStart"]);
        expect(
          await readFileContent(join(homeDir, "Documents", "Cline", "Hooks", "TaskStart")),
        ).toContain(".rulesync/hooks/session-start.sh");
      } else if (target === "kilo") {
        // Kilo's JS plugin differs from OpenCode's shape; assert command paths.
        expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");
        expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
      } else if (isPiExtensionTarget(target)) {
        assertPiExtensionHooks({ target, generatedContent });
      } else if (target === "dsh") {
        // The home patch layer mounts the generated Cordis plugin.
        expect(generatedContent).toContain('ctx.on("agent/created"');
        expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");
        expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
        expect(await readFileContent(join(homeDir, ".dsh", "cordis.patch.yml"))).toContain(
          "name: ./plugins/rulesync-hooks.mjs",
        );
      } else if (target === "copilot" || target === "copilotcli") {
        // Neither Copilot target supports the `stop` hook event, so audit.sh is
        // intentionally dropped during generation.
        const parsed = JSON.parse(generatedContent);
        expect(parsed.hooks.sessionStart).toBeDefined();
        expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/session-start.sh");
      } else if (target === "zero") {
        // The user layer gets `user`-scoped ids, so Zero's id-keyed merge of
        // the user and project layers never lets one replace the other.
        const parsed = JSON.parse(generatedContent);
        expect(parsed.hooks).toEqual([
          {
            id: "rulesync-user-sessionStart-001",
            event: "sessionStart",
            command: "sh",
            args: ["-c", ".rulesync/hooks/session-start.sh"],
            enabled: true,
          },
        ]);
      } else if (target === "zcode") {
        // In global mode the `hooks` block (with `enabled: true`) goes to
        // ~/.zcode/cli/config.json. See CANONICAL_TO_ZCODE_EVENT_NAMES in
        // src/types/hooks.ts.
        const parsedHooks = JSON.parse(generatedContent).hooks;
        expect(parsedHooks.enabled).toBe(true);
        expect(parsedHooks.events.SessionStart).toBeDefined();
        expect(parsedHooks.events.Stop).toBeDefined();
        expect(JSON.stringify(parsedHooks.events)).toContain(".rulesync/hooks/session-start.sh");
        expect(JSON.stringify(parsedHooks.events)).toContain(".rulesync/hooks/audit.sh");
      } else if (target === "gitlabduo") {
        // GitLab Duo CLI has no `stop` event, so audit.sh is dropped.
        const parsed = JSON.parse(generatedContent);
        expect(Object.keys(parsed.hooks)).toEqual(["SessionStart"]);
        expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/session-start.sh");
      } else if (target === "junie") {
        // Junie CLI supports both SessionStart and Stop (PascalCase; see
        // CANONICAL_TO_JUNIE_EVENT_NAMES), so `sessionStart` and `stop`
        // (audit.sh) both survive.
        const parsed = JSON.parse(generatedContent);
        expect(parsed.hooks.SessionStart).toBeDefined();
        expect(parsed.hooks.Stop).toBeDefined();
        expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/session-start.sh");
        expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/audit.sh");
      } else if (target === "antigravity-ide" || target === "antigravity-cli") {
        // Antigravity nests the event map under a generated `rulesync` hook name
        // and supports preToolUse/postToolUse/preModelInvocation/
        // postModelInvocation/stop, so `sessionStart` is dropped and only audit.sh
        // (mapped to `Stop`) survives generation.
        const parsed = JSON.parse(generatedContent);
        expect(parsed.rulesync.Stop).toBeDefined();
        expect(JSON.stringify(parsed)).toContain(".rulesync/hooks/audit.sh");
      } else if (target in hooksKeyedEventNames) {
        assertHooksKeyedEvents({ target, parsed: JSON.parse(generatedContent) });
      } else {
        assertHookCommandsPreserved(JSON.parse(generatedContent));
      }
    },
  );

  const crushUserConfigPath = (homeDir: string) => join(homeDir, ".config", "crush", "crush.json");

  // Covers global generation of a matcher-scoped `preToolUse` hook into the Crush user config.
  it("should generate crush hooks in the user config", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    const hooksContent = JSON.stringify(
      {
        version: 1,
        root: true,
        hooks: {
          preToolUse: [{ command: ".rulesync/hooks/audit.sh", matcher: "bash" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({
      target: "crush",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = JSON.parse(await readFileContent(crushUserConfigPath(homeDir)));
    expect(parsed.hooks.PreToolUse).toEqual([
      { matcher: "bash", command: ".rulesync/hooks/audit.sh" },
    ]);
  });

  // The user-level ~/.openhands/hooks.json is unversioned and may hold hooks
  // written by hand, so it is neither emptied nor deleted once no OpenHands
  // hooks remain, even with --delete.
  it("should keep ~/.openhands/hooks.json once no OpenHands hooks remain", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const hooksPath = join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH);
    const outputPath = join(homeDir, ".openhands", "hooks.json");

    await writeFileContent(hooksPath, JSON.stringify({ hooks: { stop: [{ command: "echo" }] } }));
    await runGenerate({
      target: "openhands",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });
    const generated = await readFileContent(outputPath);
    expect(JSON.parse(generated)).toEqual({
      stop: [{ hooks: [{ type: "command", command: "echo" }] }],
    });

    await writeFileContent(
      hooksPath,
      JSON.stringify({ hooks: { preCompact: [{ command: "echo" }] } }),
    );
    for (let run = 0; run < 2; run++) {
      await runGenerate({
        target: "openhands",
        features: "hooks",
        global: true,
        deleteFiles: true,
        env: { HOME_DIR: homeDir },
      });
      expect(await readFileContent(outputPath)).toBe(generated);
    }
  });

  // Covers the global import -> generate round trip, including the `stop` <-> `TurnEnd` mapping.
  it("should round-trip crush lifecycle hooks in the user config", async () => {
    const homeDir = getHomeDir();
    const configPath = crushUserConfigPath(homeDir);
    const hooks = {
      SessionStart: [{ command: "echo start" }],
      TurnEnd: [{ command: "echo done" }],
    };
    const options = { debug: true };
    await writeFileContent(configPath, JSON.stringify({ hooks, options }));

    await runImport({
      target: "crush",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks).toEqual({
      sessionStart: [{ type: "command", command: "echo start" }],
      stop: [{ type: "command", command: "echo done" }],
    });
    expect(imported.crush).toBeUndefined();

    // Remove the existing native hooks so the assertions prove generation wrote them back.
    await writeFileContent(configPath, JSON.stringify({ options }));
    await runGenerate({
      target: "crush",
      features: "hooks",
      global: true,
      inputRoots: [join(homeDir, RULESYNC_RELATIVE_DIR_PATH)],
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(await readFileContent(configPath));
    expect(generated.hooks).toEqual(hooks);
    expect(generated.options).toEqual(options);
  });

  it("should generate pool hooks in the user settings", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    const hooksContent = JSON.stringify(
      {
        version: 1,
        root: true,
        hooks: {
          sessionStart: [{ command: "~/hooks/session-start.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({
      target: "pool",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = load(
      await readFileContent(join(homeDir, ".config", "poolside", "settings.yaml")),
    );
    expect(parsed).toEqual({
      hooks: { SessionStart: [{ matcher: "*", command: "~/hooks/session-start.sh" }] },
    });
  });

  it("should generate devin hooks in home directory", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // In global mode Devin hooks live under the `hooks` key of
    // ~/.config/devin/config.json (shared with permissions).
    const hooksContent = JSON.stringify(
      {
        version: 1,
        root: true,
        hooks: {
          preToolUse: [{ matcher: "exec", command: ".rulesync/hooks/pre-run.sh" }],
          stop: [{ command: ".rulesync/hooks/on-stop.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({
      target: "devin",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generatedContent = await readFileContent(
      join(homeDir, ".config", "devin", "config.json"),
    );
    const parsed = JSON.parse(generatedContent);
    expect(parsed.hooks.PreToolUse).toBeDefined();
    expect(parsed.hooks.Stop).toBeDefined();
    expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/pre-run.sh");
    expect(JSON.stringify(parsed.hooks)).toContain(".rulesync/hooks/on-stop.sh");
  });

  it("should generate Kimi Code hooks in the shared user config", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: {
          sessionStart: [{ command: "notify-send 'Kimi started'" }],
          stop: [{ command: "echo 'Kimi stopped'" }],
          preToolUse: [{ command: "bash evil.sh" }],
          postToolUse: [{ command: "npm test" }],
        },
      }),
    );

    await runGenerate({
      target: "kimi-code",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = await readFileContent(join(homeDir, ".kimi-code", "config.toml"));
    const parsed = smolToml.parse(generated) as {
      hooks: Array<{ event: string; command: string }>;
    };
    expect(parsed.hooks.map(({ event }) => event)).toEqual([
      "SessionStart",
      "Stop",
      "PreToolUse",
      "PostToolUse",
    ]);
    expect(parsed.hooks.map(({ command }) => command)).toEqual([
      expect.stringContaining("notify-send 'Kimi started'"),
      expect.stringContaining("echo 'Kimi stopped'"),
      expect.stringContaining("bash evil.sh"),
      expect.stringContaining("npm test"),
    ]);
    for (const hook of parsed.hooks) {
      expect(hook.command).toContain(projectDir);
    }
  });

  it("should emit Kimi Code hook commands verbatim when runFromSourceDirectory is false", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [{ matcher: "Bash", command: "$HOME/hooks/guard.py" }],
        },
        "kimi-code": { runFromSourceDirectory: false },
      }),
    );

    await runGenerate({
      target: "kimi-code",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    ) as { hooks: Array<{ event: string; command: string; matcher?: string }> };
    expect(parsed.hooks).toEqual([
      { event: "PreToolUse", command: "$HOME/hooks/guard.py", matcher: "Bash" },
    ]);
  });

  it("should import Kimi Code hooks from the shared user config", async () => {
    const homeDir = getHomeDir();

    await writeFileContent(
      join(homeDir, ".kimi-code", "config.toml"),
      [
        "[[hooks]]",
        'event = "PreToolUse"',
        'matcher = "Bash"',
        'command = ".kimi-code/hooks/check.sh"',
        "",
        "[[hooks]]",
        'event = "Stop"',
        `command = "cd -- '/opt/company/security-hooks' && ./gate.sh"`,
      ].join("\n"),
    );

    await runImport({
      target: "kimi-code",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks.preToolUse).toEqual([
      {
        type: "command",
        matcher: "Bash",
        command: ".kimi-code/hooks/check.sh",
      },
    ]);
    expect(imported.hooks.stop).toEqual([
      {
        type: "command",
        command: "cd -- '/opt/company/security-hooks' && ./gate.sh",
      },
    ]);

    await runGenerate({
      target: "kimi-code",
      features: "hooks",
      global: true,
      inputRoots: [join(homeDir, RULESYNC_RELATIVE_DIR_PATH)],
      env: { HOME_DIR: homeDir },
    });
    const regenerated = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    ) as { hooks: Array<{ event: string; command: string }> };
    expect(regenerated.hooks[0]?.command.match(/cd (?:--|\/d) /g)).toHaveLength(1);
    const regeneratedStop = regenerated.hooks.find(({ event }) => event === "Stop");
    expect(regeneratedStop?.command).toContain("RULESYNC_KIMI_HOOK_CWD=1");
    expect(regeneratedStop?.command).toContain("cd -- '/opt/company/security-hooks' && ./gate.sh");
  });

  it("should generate codewhale hooks into the [hooks] table of the user config", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(homeDir, ".codewhale", "config.toml"),
      [
        'model = "deepseek-v4"',
        "",
        "[hooks]",
        "enabled = false",
        "default_timeout_secs = 20",
        "",
      ].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: { stop: [{ command: ".rulesync/hooks/audit.sh" }] },
      }),
    );

    await runGenerate({
      target: "codewhale",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = smolToml.parse(
      await readFileContent(join(homeDir, ".codewhale", "config.toml")),
    );
    // Unrelated settings and the `[hooks]` table's own settings survive.
    expect(parsed.model).toBe("deepseek-v4");
    expect(parsed.hooks).toEqual({
      enabled: false,
      default_timeout_secs: 20,
      hooks: [{ event: "turn_end", command: ".rulesync/hooks/audit.sh" }],
    });
    expect(await fileExists(join(homeDir, ".codewhale", "hooks.toml"))).toBe(false);
  });

  it("should share dsh's home patch layer between hooks and mcp, each owning its rows", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const env = { HOME_DIR: homeDir };
    const hooksPath = join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH);
    const patchPath = join(homeDir, ".dsh", "cordis.patch.yml");
    const pluginPath = join(homeDir, ".dsh", "plugins", "rulesync-hooks.mjs");
    const userPatch = "- id: web-settings\n  config:\n    port: !!js ctx.webStartup.port ?? 3080\n";
    const run = (features: string, options: { deleteFiles?: boolean; check?: boolean } = {}) =>
      runGenerate({ target: "dsh", features, global: true, env, ...options });

    await writeFileContent(patchPath, `# mine\n${userPatch}`);
    await writeFileContent(
      hooksPath,
      JSON.stringify({ hooks: { preToolUse: [{ matcher: "Bash", command: "guard" }] } }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { docs: { command: "docs-server" } } }),
    );

    // Hooks alone: the row is appended and the user's comment stays.
    await run("hooks");
    expect(await readFileContent(patchPath)).toBe(
      `# mine\n${userPatch}- insert:\n    - id: rulesync-hooks\n      name: ./plugins/rulesync-hooks.mjs\n`,
    );

    await run("hooks,mcp");
    await run("hooks,mcp", { check: true });
    const both = await readFileContent(patchPath);
    expect(both).toContain(userPatch);
    expect(both).toContain("id: rulesync-hooks");
    expect(both).toContain("serverName: docs");

    // Each feature on its own leaves the other's row alone, --delete included.
    await run("mcp", { deleteFiles: true });
    await run("hooks", { deleteFiles: true });
    expect(await readFileContent(patchPath)).toBe(both);

    // The hooks source is gone while mcp still writes the file: only the hooks
    // row and the plugin go.
    await removeFile(hooksPath);
    await run("hooks,mcp", { deleteFiles: true });
    expect(await fileExists(pluginPath)).toBe(false);
    const mcpOnly = await readFileContent(patchPath);
    expect(mcpOnly).toContain(userPatch);
    expect(mcpOnly).not.toContain("rulesync-hooks");
    expect(mcpOnly).toContain("serverName: docs");
  });

  it("should not generate dsh hooks in project mode, which has no patch layer", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: "echo pre" }] } }),
    );

    await runGenerate({ target: "dsh", features: "hooks", env: { HOME_DIR: homeDir } });

    expect(await fileExists(join(projectDir, ".dsh"))).toBe(false);
    expect(await fileExists(join(homeDir, ".dsh"))).toBe(false);
  });

  it("should not generate gajaecode hooks in project mode, where Gajae-Code loads none", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: "echo pre" }] } }),
    );

    await runGenerate({ target: "gajaecode", features: "hooks", env: { HOME_DIR: homeDir } });

    expect(await fileExists(join(projectDir, ".gjc", "extensions", "rulesync-hooks.ts"))).toBe(
      false,
    );
    expect(
      await fileExists(join(homeDir, ".gjc", "agent", "extensions", "rulesync-hooks.ts")),
    ).toBe(false);
  });

  it("should generate Codebuff hooks into ~/.agents/hooks.json, keeping Freebuff's own hooks with preserveUnownedHooks", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const hooksJsonPath = join(homeDir, ".agents", "hooks.json");
    const desktopHook = {
      matcher: "Write",
      hooks: [{ type: "command", command: "desktop.sh", timeout: 30 }],
    };

    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnownedHooks: true }),
    );
    await writeFileContent(hooksJsonPath, JSON.stringify({ hooks: { PreToolUse: [desktopHook] } }));
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [{ command: "guard.sh", matcher: "Bash", timeout: 90 }],
          postToolUse: [{ command: "fmt.sh", matcher: "Edit|Write" }],
          stop: [{ command: "notify.sh" }],
        },
      }),
    );

    const run = (options: { deleteFiles?: boolean } = {}) =>
      runGenerate({
        target: "codebuff",
        features: "hooks",
        global: true,
        ...options,
        env: { HOME_DIR: homeDir },
      });

    await run();
    const first = await readFileContent(hooksJsonPath);
    // Only PreToolUse/PostToolUse run in Freebuff, and the timeout is capped at 60s.
    expect(JSON.parse(first)).toEqual({
      hooks: {
        PreToolUse: [
          desktopHook,
          { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh", timeout: 60 }] },
        ],
        PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "fmt.sh" }] }],
      },
    });

    // Generating again, and with `--delete`, keeps the file byte for byte.
    await run();
    expect(await readFileContent(hooksJsonPath)).toBe(first);
    await run({ deleteFiles: true });
    await run({ deleteFiles: true });
    expect(await readFileContent(hooksJsonPath)).toBe(first);
  });

  it("should keep Freebuff's own Codebuff hooks by default and replace them with preserveUnownedHooks: false", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const hooksJsonPath = join(homeDir, ".agents", "hooks.json");
    const desktopHook = {
      matcher: "Write",
      hooks: [{ type: "command", command: "desktop.sh", timeout: 30 }],
    };
    const generatedHook = { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] };

    await writeFileContent(hooksJsonPath, JSON.stringify({ hooks: { PreToolUse: [desktopHook] } }));
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ command: "guard.sh", matcher: "Bash" }] },
      }),
    );
    const run = () =>
      runGenerate({
        target: "codebuff",
        features: "hooks",
        global: true,
        env: { HOME_DIR: homeDir },
      });

    // No `preserveUnownedHooks` in the config: the Desktop hook survives.
    await run();
    expect(JSON.parse(await readFileContent(hooksJsonPath)).hooks.PreToolUse).toEqual([
      desktopHook,
      generatedHook,
    ]);

    // An explicit `false` replaces the whole hook list.
    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnownedHooks: false }),
    );
    await run();
    expect(JSON.parse(await readFileContent(hooksJsonPath)).hooks.PreToolUse).toEqual([
      generatedHook,
    ]);
  });

  it("should generate jcode hooks into the [hooks] table of the user config", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(homeDir, ".jcode", "config.toml"),
      ['model = "claude"', "", "[hooks]", "pre_tool_timeout_ms = 5000", ""].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [{ command: ".rulesync/hooks/guard.sh", matcher: "Bash" }],
          stop: [{ command: ".rulesync/hooks/notify.sh" }],
        },
      }),
    );

    await runGenerate({
      target: "jcode",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = smolToml.parse(await readFileContent(join(homeDir, ".jcode", "config.toml")));
    expect(parsed.model).toBe("claude");
    // jcode has no matcher, so the Bash guard runs before every tool call.
    expect(parsed.hooks).toEqual({
      pre_tool_timeout_ms: 5000,
      pre_tool: ".rulesync/hooks/guard.sh",
      turn_end: ".rulesync/hooks/notify.sh",
    });
  });

  it("should import jcode hooks, keeping native-only keys in the jcode block", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, ".jcode", "config.toml"),
      ["[hooks]", 'session_start = "start.sh"', 'post_tool_feedback = ["vale.sh"]', ""].join("\n"),
    );

    await runImport({
      target: "jcode",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks.sessionStart).toEqual([{ type: "command", command: "start.sh" }]);
    expect(imported.jcode.hooks.post_tool_feedback).toEqual([
      { type: "command", command: "vale.sh" },
    ]);
  });

  it("should generate Freehand hooks and MCP servers into one config.json, keeping its other keys", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const configPath = join(homeDir, ".freehand", "config.json");

    await writeFileContent(
      configPath,
      JSON.stringify({ model: "claude-opus-5-5", projects: { "/work": "trusted" } }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [{ command: "guard.sh", matcher: "Bash", timeout: 10 }],
          postToolUse: [{ command: "edit-log.sh", matcher: "Edit" }],
          stop: [{ command: "notify.sh" }],
        },
      }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { files: { command: "npx", args: ["-y", "files"] } } }),
    );

    await runGenerate({
      target: "freehand",
      features: "hooks,mcp",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(JSON.parse(await readFileContent(configPath))).toEqual({
      model: "claude-opus-5-5",
      projects: { "/work": "trusted" },
      mcp_servers: { files: { command: "npx", args: ["-y", "files"] } },
      // Freehand's only tool is bash, so the Edit hook has nowhere to run.
      hooks: {
        pre_bash: [{ command: "guard.sh", timeout_s: 10 }],
        post_turn: [{ command: "notify.sh" }],
      },
    });

    // `--delete` never removes the user's settings file.
    await runGenerate({
      target: "freehand",
      features: "hooks,mcp",
      global: true,
      deleteFiles: true,
      env: { HOME_DIR: homeDir },
    });
    expect(JSON.parse(await readFileContent(configPath)).model).toBe("claude-opus-5-5");
  });

  it("should import Freehand hooks from config.json", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, ".freehand", "config.json"),
      JSON.stringify({
        hooks: { on_session_start: "start.sh", pre_bash: [{ command: "guard.sh", timeout_s: 5 }] },
      }),
    );

    await runImport({
      target: "freehand",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks).toEqual({
      sessionStart: [{ type: "command", command: "start.sh" }],
      preToolUse: [{ type: "command", command: "guard.sh", timeout: 5, matcher: "Bash" }],
    });
  });

  it("should generate vibe hooks in home directory", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    const hooksContent = JSON.stringify(
      {
        version: 1,
        root: true,
        hooks: {
          preToolUse: [{ command: ".rulesync/hooks/audit.sh", matcher: "bash" }],
          stop: [{ command: ".rulesync/hooks/session-start.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({
      target: "vibe",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generatedContent = await readFileContent(join(homeDir, ".vibe", "hooks.toml"));
    expect(generatedContent).toContain('type = "pre_tool"');
    expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
    expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");

    expect(await fileExists(join(homeDir, ".vibe", "config.toml"))).toBe(false);
  });

  it("should generate hermesagent hooks in home directory", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // Hermes Agent has no project-scoped hooks location; hooks are merged into
    // the shared global ~/.hermes/config.yaml (YAML, global only) under
    // Hermes's real `VALID_HOOKS` event keys — NOT a `hooks.rulesync` blob,
    // which Hermes would silently ignore.
    const hooksContent = JSON.stringify(
      {
        version: 1,
        root: true,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          preToolUse: [
            { type: "command", command: ".rulesync/hooks/audit.sh", matcher: "terminal" },
          ],
          postToolUse: [{ type: "command", command: ".rulesync/hooks/lint.sh", asyncRewake: true }],
          // Not part of Hermes's VALID_HOOKS mapping table — must be dropped.
          worktreeCreate: [{ command: ".rulesync/hooks/wt.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({
      target: "hermesagent",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // The config is YAML; assert the canonical hooks survive generation under
    // Hermes's real, functioning event keys.
    const generatedContent = await readFileContent(
      join(homeDir, getHermesagentGlobalDir(), "config.yaml"),
    );
    expect(generatedContent).not.toContain("rulesync:");
    expect(generatedContent).toContain("on_session_start");
    expect(generatedContent).toContain("pre_tool_call");
    expect(generatedContent).toContain(".rulesync/hooks/session-start.sh");
    expect(generatedContent).toContain(".rulesync/hooks/audit.sh");
    expect(generatedContent).toContain("matcher: terminal");
    expect(generatedContent).toContain("async_rewake: true");
    expect(generatedContent).not.toContain(".rulesync/hooks/wt.sh");
  });

  it("should import Hermes native-only hooks without dropping them", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, getHermesagentGlobalDir(), "config.yaml"),
      [
        "hooks:",
        "  pre_tool_call:",
        "    - command: .rulesync/hooks/audit.sh",
        "      matcher: terminal",
        "  pre_api_request:",
        "    - command: .rulesync/hooks/sign-request.sh",
      ].join("\n"),
    );

    await runImport({
      target: "hermesagent",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH)),
    );
    expect(imported.hooks.preToolUse).toEqual([
      {
        type: "command",
        command: ".rulesync/hooks/audit.sh",
        matcher: "terminal",
      },
    ]);
    expect(imported.hermesagent.hooks.pre_api_request).toEqual([
      {
        type: "command",
        command: ".rulesync/hooks/sign-request.sh",
      },
    ]);
  });

  it("should generate reasonix hooks in home directory", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    const hooksContent = JSON.stringify(
      {
        version: 1,
        root: true,
        hooks: {
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
        },
      },
      null,
      2,
    );
    await writeFileContent(join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH), hooksContent);

    await runGenerate({
      target: "reasonix",
      features: "hooks",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generatedContent = await readFileContent(join(homeDir, ".reasonix", "settings.json"));
    const parsed = JSON.parse(generatedContent);
    expect(parsed.hooks.Stop).toEqual([{ command: ".rulesync/hooks/audit.sh" }]);
  });
});
