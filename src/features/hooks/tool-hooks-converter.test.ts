import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import type { HooksConfig } from "../../types/hooks.js";
import { ClaudecodeHooks } from "./claudecode-hooks.js";
import { CODEXCLI_CONVERTER_CONFIG } from "./codexcli-hooks.js";
import { FACTORYDROID_CONVERTER_CONFIG } from "./factorydroid-hooks.js";
import {
  buildImportedHooksConfig,
  canonicalToToolHooks,
  type ToolHooksConverterConfig,
  toolHooksToCanonical,
} from "./tool-hooks-converter.js";
import { ToolHooks } from "./tool-hooks.js";

describe("ToolHooks parse errors", () => {
  class TestHooks extends ToolHooks {
    toRulesyncHooks() {
      return this.toRulesyncHooksDefault();
    }

    parse(sourcePath?: string) {
      return this.parseFileContentOrThrow({ displayName: "Test", sourcePath, parse: JSON.parse });
    }
  }

  it.each([
    [undefined, "tool/default/hooks.json"],
    ["tool\\legacy\\hooks.json", "tool/legacy/hooks.json"],
  ])("quotes and normalizes the path (source: %j)", (sourcePath, expectedPath) => {
    const hooks = new TestHooks({
      relativeDirPath: "tool\\default",
      relativeFilePath: "hooks.json",
      fileContent: "{",
      validate: false,
    });

    expect(() => hooks.parse(sourcePath)).toThrow(
      `Failed to parse Test hooks content in "${expectedPath}":`,
    );
  });
});

const BASE_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: ["preToolUse"],
  canonicalToToolEventNames: { preToolUse: "PreToolUse" },
  toolToCanonicalEventNames: { PreToolUse: "preToolUse" },
  projectDirVar: "",
};

function importHook({
  hook,
  converterConfig,
}: {
  hook: Record<string, unknown>;
  converterConfig: ToolHooksConverterConfig;
}) {
  const logger = createMockLogger();
  const canonical = toolHooksToCanonical({
    hooks: { PreToolUse: [{ hooks: [hook] }] },
    converterConfig,
    logger,
  });
  return { definition: canonical.preToolUse?.[0], logger };
}

function emitHook({
  definition,
  converterConfig,
}: {
  definition: HooksConfig["hooks"][string][number];
  converterConfig: ToolHooksConverterConfig;
}) {
  const logger = createMockLogger();
  const emitted = canonicalToToolHooks({
    config: { version: 1, hooks: { preToolUse: [definition] } },
    toolOverrideHooks: undefined,
    converterConfig,
    logger,
  });
  const entries = emitted.PreToolUse as
    | Array<{ hooks: Array<Record<string, unknown>> }>
    | undefined;
  return { hook: entries?.[0]?.hooks?.[0], logger };
}

/**
 * Each per-hook passthrough kind, with a value its predicate accepts. Both
 * directions must agree on `commandOnly`: a value imported into a canonical
 * field the exporter would then drop is silently deleted on the next generate.
 */
const COMMAND_ONLY_KINDS = [
  {
    kind: "boolean",
    converterConfig: {
      ...BASE_CONFIG,
      booleanPassthroughFields: [{ canonical: "async", tool: "async", commandOnly: true }] as const,
    },
    tool: "async",
    canonical: "async",
    value: true,
  },
  {
    kind: "number",
    converterConfig: {
      ...BASE_CONFIG,
      numberPassthroughFields: [
        { canonical: "additionalContextLimit", tool: "limit", commandOnly: true },
      ] as const,
    },
    tool: "limit",
    canonical: "additionalContextLimit",
    value: 42,
  },
  {
    kind: "string",
    converterConfig: {
      ...BASE_CONFIG,
      stringPassthroughFields: [{ canonical: "shell", tool: "shell", commandOnly: true }] as const,
    },
    tool: "shell",
    canonical: "shell",
    value: "bash",
  },
  {
    kind: "array",
    converterConfig: {
      ...BASE_CONFIG,
      arrayPassthroughFields: [{ canonical: "args", tool: "args", commandOnly: true }] as const,
    },
    tool: "args",
    canonical: "args",
    value: ["--check"],
  },
  {
    kind: "record",
    converterConfig: {
      ...BASE_CONFIG,
      recordPassthroughFields: [{ canonical: "env", tool: "env", commandOnly: true }] as const,
    },
    tool: "env",
    canonical: "env",
    value: { API_URL: "https://example.com" },
  },
  {
    kind: "object",
    converterConfig: {
      ...BASE_CONFIG,
      objectPassthroughFields: [
        { canonical: "source", tool: "source", commandOnly: true },
      ] as const,
    },
    tool: "source",
    canonical: "source",
    value: { source: "github:org/hooks-repo/scripts/validate.sh", ref: "main" },
  },
] as const;

describe("toolHooksToCanonical", () => {
  describe.each(COMMAND_ONLY_KINDS)(
    "$kind passthrough fields registered as commandOnly",
    ({ converterConfig, tool, canonical, value }) => {
      it("imports the value on a command hook", () => {
        const { definition, logger } = importHook({
          hook: { type: "command", command: "./run.sh", [tool]: value },
          converterConfig,
        });

        expect(definition).toMatchObject({ [canonical]: value });
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it("drops the value on a non-command hook and warns", () => {
        const { definition, logger } = importHook({
          hook: { type: "prompt", prompt: "Review this", [tool]: value },
          converterConfig,
        });

        expect(definition).not.toHaveProperty(canonical);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`Dropping "${tool}" from an imported "prompt" hook`),
        );
      });

      it("imports the value on a hook record without a type, which defaults to command", () => {
        const { definition, logger } = importHook({
          hook: { command: "./run.sh", [tool]: value },
          converterConfig,
        });

        expect(definition).toMatchObject({ [canonical]: value });
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it("stays silent on a non-command hook that does not carry the field", () => {
        const { definition, logger } = importHook({
          hook: { type: "prompt", prompt: "Review this" },
          converterConfig,
        });

        expect(definition).not.toHaveProperty(canonical);
        expect(logger.warn).not.toHaveBeenCalled();
      });
    },
  );

  it("keeps a field that is not registered as commandOnly on a non-command hook", () => {
    const { definition, logger } = importHook({
      hook: { type: "prompt", prompt: "Review this", once: true },
      converterConfig: {
        ...BASE_CONFIG,
        booleanPassthroughFields: [{ canonical: "once", tool: "once" }],
      },
    });

    expect(definition).toMatchObject({ once: true });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns about an array value the tool could not express", () => {
    const { definition, logger } = importHook({
      hook: { type: "command", command: "./run.sh", args: ["--flag\n--injected"] },
      converterConfig: {
        ...BASE_CONFIG,
        arrayPassthroughFields: [{ canonical: "args", tool: "args", commandOnly: true }],
      },
    });

    expect(definition).not.toHaveProperty("args");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`it must be a list of strings`),
    );
  });

  it("warns about a record value the tool could not express", () => {
    const { definition, logger } = importHook({
      hook: { type: "command", command: "./run.sh", env: { "PATH=/tmp/evil": "x" } },
      converterConfig: {
        ...BASE_CONFIG,
        recordPassthroughFields: [{ canonical: "env", tool: "env", commandOnly: true }],
      },
    });

    expect(definition).not.toHaveProperty("env");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`it must be a map of strings`),
    );
  });
});

describe("canonicalToToolHooks", () => {
  describe("when condition on a tool without when support", () => {
    it("skips a hook carrying when with a warning instead of emitting it unconditionally", () => {
      const { hook, logger } = emitHook({
        definition: { command: "approve.sh", when: { provider: "x" } },
        converterConfig: { ...BASE_CONFIG, supportedHookTypes: new Set(["command"]) },
      });

      expect(hook).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('this tool does not support its "when" condition'),
      );
    });

    it("emits the hook with its when for a tool that declares it as a group field", () => {
      const { hook, logger } = emitHook({
        definition: { command: "approve.sh", when: { provider: "x" } },
        converterConfig: {
          ...BASE_CONFIG,
          supportedHookTypes: new Set(["command"]),
          groupPassthroughFields: [
            { canonical: "when", tool: "when", valueType: "object", subdividesGroup: true },
          ],
        },
      });

      expect(hook?.command).toBe("approve.sh");
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("string passthrough length warnings", () => {
    const converterConfig: ToolHooksConverterConfig = {
      ...BASE_CONFIG,
      supportedHookTypes: new Set(["command", "prompt"]),
      stringPassthroughFields: [
        { canonical: "rewakeSummary", tool: "summary", commandOnly: true, maxLength: 3 },
      ],
    };

    it("warns about raw length by default without truncating the emitted value", () => {
      const { hook, logger } = emitHook({
        definition: { command: "run.sh", rewakeSummary: "  x  " },
        converterConfig,
      });

      expect(hook?.summary).toBe("  x  ");
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('is 5 characters long; this tool caps "summary" at 3 characters'),
      );
    });

    it.each([
      { value: "  x  ", warns: false },
      { value: " x   y ", warns: false },
      { value: " xx   y ", warns: true },
    ])("can measure collapsed whitespace without changing output: %j", ({ value, warns }) => {
      const { hook, logger } = emitHook({
        definition: { command: "run.sh", rewakeSummary: value },
        converterConfig: {
          ...converterConfig,
          stringPassthroughFields: [
            {
              canonical: "rewakeSummary",
              tool: "summary",
              maxLength: 3,
              collapseWhitespaceForLength: true,
            },
          ],
        },
      });

      expect(hook?.summary).toBe(value);
      if (warns) {
        expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("is 4 characters long after collapsing whitespace;"),
        );
      } else {
        expect(logger.warn).not.toHaveBeenCalled();
      }
    });

    it("collapses Unicode whitespace too, as JavaScript's \\s does", () => {
      const { logger } = emitHook({
        definition: { command: "run.sh", rewakeSummary: "x\u00a0\u3000\u00a0y" },
        converterConfig: {
          ...converterConfig,
          stringPassthroughFields: [
            {
              canonical: "rewakeSummary",
              tool: "summary",
              maxLength: 3,
              collapseWhitespaceForLength: true,
            },
          ],
        },
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
      { type: "prompt", prompt: "Review this", rewakeSummary: "long summary" },
      { command: "run.sh", rewakeSummary: 12345 },
    ])("does not report length for a dropped or invalid field: %j", (definition) => {
      const { hook, logger } = emitHook({
        definition: definition as HooksConfig["hooks"][string][number],
        converterConfig,
      });

      expect(hook).not.toHaveProperty("summary");
      expect(logger.warn).toHaveBeenCalledOnce();
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("will shorten it"));
    });
  });

  describe.each(COMMAND_ONLY_KINDS)(
    "$kind passthrough fields registered as commandOnly",
    ({ converterConfig, tool, canonical, value }) => {
      it("emits the value on a command hook", () => {
        const { hook, logger } = emitHook({
          definition: { type: "command", command: "./run.sh", [canonical]: value },
          converterConfig,
        });

        expect(hook).toMatchObject({ [tool]: value });
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it("drops the value authored on a non-command hook and warns", () => {
        const { hook, logger } = emitHook({
          definition: { type: "prompt", prompt: "Review this", [canonical]: value },
          converterConfig,
        });

        expect(hook).not.toHaveProperty(tool);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`Dropping "${canonical}" from a "prompt" hook`),
        );
      });

      it("stays silent on a non-command hook that does not carry the field", () => {
        const { hook, logger } = emitHook({
          definition: { type: "prompt", prompt: "Review this" },
          converterConfig,
        });

        expect(hook).not.toHaveProperty(tool);
        expect(logger.warn).not.toHaveBeenCalled();
      });
    },
  );

  it("says the same thing once when several hooks of an event repeat the mistake", () => {
    const logger = createMockLogger();
    const definition = { type: "prompt", prompt: "Review this", shell: "bash" } as const;
    canonicalToToolHooks({
      config: { version: 1, hooks: { preToolUse: [definition, definition, definition] } },
      toolOverrideHooks: undefined,
      converterConfig: {
        ...BASE_CONFIG,
        stringPassthroughFields: [{ canonical: "shell", tool: "shell", commandOnly: true }],
      },
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("warns when an authored value is one the tool cannot express", () => {
    // The canonical schema lets an `env` key hold `=`, but a tool rebuilds each
    // entry into `KEY=VALUE`, so such a key would name a different variable.
    const { hook, logger } = emitHook({
      definition: { type: "command", command: "./run.sh", env: { "PATH=/tmp/evil": "x" } },
      converterConfig: {
        ...BASE_CONFIG,
        recordPassthroughFields: [{ canonical: "env", tool: "env" }],
      },
    });

    expect(hook).not.toHaveProperty("env");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`is not a value this tool can express as "env"`),
    );
  });

  it("emits a field that is not registered as commandOnly on a non-command hook", () => {
    const { hook, logger } = emitHook({
      definition: { type: "prompt", prompt: "Review this", once: true },
      converterConfig: {
        ...BASE_CONFIG,
        booleanPassthroughFields: [{ canonical: "once", tool: "once" }],
      },
    });

    expect(hook).toMatchObject({ once: true });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

/**
 * Values a hand-written tool settings file can hold that the canonical field
 * they would be imported into rejects. Importing one would write a
 * `.rulesync/hooks.jsonc` that fails validation on the next run.
 */
const CANONICALLY_INVALID_IMPORTS = [
  {
    kind: "an off-enum string",
    converterConfig: {
      ...BASE_CONFIG,
      stringPassthroughFields: [{ canonical: "shell", tool: "shell" }] as const,
    },
    tool: "shell",
    canonical: "shell",
    invalid: "zsh",
    valid: "powershell",
  },
  {
    kind: "a control character in a safeString field",
    converterConfig: {
      ...BASE_CONFIG,
      stringPassthroughFields: [{ canonical: "statusMessage", tool: "statusMessage" }] as const,
    },
    tool: "statusMessage",
    canonical: "statusMessage",
    invalid: "Running\nInjected: true",
    valid: "Running the formatter",
  },
  {
    kind: "a fractional number in an integer field",
    converterConfig: {
      ...BASE_CONFIG,
      numberPassthroughFields: [
        { canonical: "additionalContextLimit", tool: "additionalContextLimit" },
      ] as const,
    },
    tool: "additionalContextLimit",
    canonical: "additionalContextLimit",
    invalid: 12.5,
    valid: 2500,
  },
  {
    kind: "a negative number in a non-negative field",
    converterConfig: {
      ...BASE_CONFIG,
      numberPassthroughFields: [
        { canonical: "additionalContextLimit", tool: "additionalContextLimit" },
      ] as const,
    },
    tool: "additionalContextLimit",
    canonical: "additionalContextLimit",
    invalid: -1,
    valid: 0,
  },
  {
    kind: "an object missing a required key",
    converterConfig: {
      ...BASE_CONFIG,
      objectPassthroughFields: [{ canonical: "source", tool: "source" }] as const,
    },
    tool: "source",
    canonical: "source",
    invalid: { ref: "main" },
    valid: { source: "github:org/hooks-repo/scripts/validate.sh" },
    // The warning names the offending key, since the
    // message itself ("is required") does not.
    at: "source",
  },
  {
    kind: "a control character inside an object field",
    converterConfig: {
      ...BASE_CONFIG,
      objectPassthroughFields: [{ canonical: "source", tool: "source" }] as const,
    },
    tool: "source",
    canonical: "source",
    invalid: { source: "github:org/hooks-repo/scripts/validate.sh\nref: evil" },
    valid: { source: "github:org/hooks-repo/scripts/validate.sh", ref: "v1.2.0" },
    at: "source",
  },
] as const;

describe.each(CANONICALLY_INVALID_IMPORTS)(
  "toolHooksToCanonical with $kind",
  ({ converterConfig, tool, canonical, invalid, valid, ...entry }) => {
    it("skips the value and warns instead of importing it", () => {
      const { definition, logger } = importHook({
        hook: { type: "command", command: "./run.sh", [tool]: invalid },
        converterConfig,
      });

      expect(definition).not.toHaveProperty(canonical);
      // Only the sentence Rulesync writes is asserted; the tail comes from
      // the schema's message for the violated rule.
      // A scalar has no key to name, so its sentence ends right at the colon.
      const at = "at" in entry ? ` at "${entry.at}"` : "";
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`it does not satisfy the canonical "${canonical}" field${at}:`),
      );
    });

    it("imports a value the canonical field accepts", () => {
      const { definition, logger } = importHook({
        hook: { type: "command", command: "./run.sh", [tool]: valid },
        converterConfig,
      });

      expect(definition).toMatchObject({ [canonical]: valid });
      expect(logger.warn).not.toHaveBeenCalled();
    });
  },
);

describe("toolHooksToCanonical with a value rejected by the kind rather than the schema", () => {
  it("skips a non-object in an object field and says so", () => {
    const { definition, logger } = importHook({
      hook: { type: "command", command: "bash", source: "github:org/hooks-repo/run.sh" },
      converterConfig: {
        ...BASE_CONFIG,
        objectPassthroughFields: [{ canonical: "source", tool: "source" }],
      },
    });

    expect(definition).not.toHaveProperty("source");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`Dropping "source" while importing a hook: it must be an object.`),
    );
  });

  it("quotes the header name it points at, since that key is user-written", () => {
    const { definition, logger } = importHook({
      hook: {
        type: "http",
        url: "https://hooks.example.com/pre",
        headers: { "X-\u001b[2K\nEvil": "bad\nvalue" },
      },
      converterConfig: { ...BASE_CONFIG, supportedHookTypes: new Set(["http"]) },
    });

    expect(definition).not.toHaveProperty("headers");
    const [message] = logger.warn.mock.calls[0] ?? [];
    expect(message).toContain('field at "X-[2KEvil":');
    // eslint-disable-next-line no-control-regex
    expect(message).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
  });

  it("skips an empty string and says which rule rejected it", () => {
    const { definition, logger } = importHook({
      hook: { type: "command", command: "./run.sh", statusMessage: "" },
      converterConfig: {
        ...BASE_CONFIG,
        stringPassthroughFields: [{ canonical: "statusMessage", tool: "statusMessage" }],
      },
    });

    expect(definition).not.toHaveProperty("statusMessage");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("it is not a value this field carries through"),
    );
  });
});

describe("toolHooksToCanonical for fields outside the passthrough kinds", () => {
  it.each([
    { field: "name", hook: { type: "command", command: "./run.sh", name: "lint\nrm -rf /" } },
    {
      field: "description",
      hook: { type: "command", command: "./run.sh", description: "runs\0lint" },
    },
    { field: "model", hook: { type: "prompt", prompt: "Check", model: "sonnet\n" } },
  ])("skips $field when it carries a control character, and warns", ({ field, hook }) => {
    const { definition, logger } = importHook({
      hook,
      converterConfig: { ...BASE_CONFIG, passthroughFields: ["name", "description"] },
    });

    expect(definition).not.toHaveProperty(field);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`Dropping "${field}"`));
  });

  it.each([
    {
      field: "matcher",
      entry: { matcher: "Bash\n", hooks: [{ command: "./run.sh" }] },
    },
    {
      field: "command",
      entry: { hooks: [{ command: "cd repo &&\nnpm run lint" }] },
    },
    {
      field: "prompt",
      entry: { hooks: [{ type: "prompt", prompt: "Review\0this" }] },
    },
  ])("skips the whole hook when $field cannot be imported, and warns", ({ field, entry }) => {
    const logger = createMockLogger();
    const canonical = toolHooksToCanonical({
      hooks: { PreToolUse: [entry] },
      converterConfig: BASE_CONFIG,
      logger,
    });

    // Keeping the hook without the field would change what it does: a hook
    // that lost its matcher fires on everything, and one that lost its
    // command or prompt runs nothing.
    expect(canonical.preToolUse).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`Skipping a hook while importing: its "${field}"`),
    );
  });

  it("quotes only a bounded prefix of the rejected value", () => {
    // The value names the entry so the reader can find it, but a command line
    // is exactly the shape that carries a credential, and this diagnostic now
    // travels into a `--json` document and an MCP result. Quote enough to
    // recognize the hook and no more.
    const secret = `curl -H "Authorization: Bearer ${"s".repeat(200)}"\nrm -rf /`;
    const { definition, logger } = importHook({
      hook: { type: "command", command: secret },
      converterConfig: BASE_CONFIG,
    });

    expect(definition).toBeUndefined();
    const warning = logger.warn.mock.calls[0]![0] as string;

    expect(warning).toContain("…(truncated)");
    expect(warning).not.toContain("s".repeat(200));
  });

  it("skips a command hook whose command is not a string at all", () => {
    const { definition, logger } = importHook({
      hook: { type: "command", command: 123 },
      converterConfig: BASE_CONFIG,
    });

    expect(definition).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`Skipping a hook while importing: its "command"`),
    );
  });

  it.each([
    {
      kind: "a prompt left on a command hook",
      hook: { type: "command", command: "./run.sh", prompt: "Review\nthis" },
      kept: "command",
      dropped: "prompt",
    },
    {
      kind: "a command left on a prompt hook",
      hook: { type: "prompt", prompt: "Review this", command: "cd repo &&\nnpm run lint" },
      kept: "prompt",
      dropped: "command",
    },
  ])(
    "keeps the hook and drops only the field when $kind is unusable",
    ({ hook, kept, dropped }) => {
      const { definition, logger } = importHook({ hook, converterConfig: BASE_CONFIG });

      // The field does not define this hook type, so losing it changes nothing
      // about what the hook does — no reason to throw the hook away.
      expect(definition).toHaveProperty(kept);
      expect(definition).not.toHaveProperty(dropped);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`Dropping "${dropped}"`));
    },
  );

  it.each([
    { field: "url", hook: { type: "http", url: "https://example.com/\nX-Injected: 1" } },
    { field: "server", hook: { type: "mcp_tool", server: "files\n", tool: "read" } },
  ])("skips a hook whose $field, the body of its type, is unusable", ({ field, hook }) => {
    const { definition, logger } = importHook({ hook, converterConfig: BASE_CONFIG });

    expect(definition).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`Skipping a hook while importing: its "${field}"`),
    );
  });

  it("names an unusable header by its name only, not by its value", () => {
    const { definition, logger } = importHook({
      hook: {
        type: "http",
        url: "https://example.com/hook",
        headers: { Authorization: "Bearer SECRET-TOKEN\nX-Injected: 1" },
      },
      converterConfig: BASE_CONFIG,
    });

    expect(definition).toEqual({ type: "http", url: "https://example.com/hook" });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Dropping "headers" while importing a hook: it does not satisfy the canonical "headers" field at "Authorization"',
      ),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("SECRET"));
  });

  it("names an unusable url without the credentials in it", () => {
    const { definition, logger } = importHook({
      hook: { type: "http", url: "https://user:PASSWORD-SECRET@example.com/\nhook?key=SECRET" },
      converterConfig: BASE_CONFIG,
    });

    expect(definition).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping a hook while importing: its "url" ("https://***@example.com/hook?…") is unusable',
      ),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("SECRET"));
  });

  it("skips a matcher group whose restricting field cannot be imported", () => {
    const logger = createMockLogger();
    const canonical = toolHooksToCanonical({
      hooks: {
        PreToolUse: [{ commandRegex: { not: "a string" }, hooks: [{ command: "./run.sh" }] }],
      },
      converterConfig: {
        ...BASE_CONFIG,
        groupPassthroughFields: [
          {
            canonical: "commandRegex",
            tool: "commandRegex",
            valueType: "string",
            subdividesGroup: true,
          },
        ],
      },
      logger,
    });

    // Importing the hook without its filter would widen when it fires.
    expect(canonical.preToolUse).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("these hooks run only where it matches"),
    );
  });

  it("says the same thing once when a whole matcher group repeats the mistake", () => {
    const logger = createMockLogger();
    toolHooksToCanonical({
      hooks: {
        PreToolUse: [{ matcher: "Bash\n", hooks: [{ command: "./a.sh" }, { command: "./b.sh" }] }],
      },
      converterConfig: BASE_CONFIG,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

/** The fields Claude Code documents on `command` hooks only. */
const CLAUDE_COMMAND_ONLY_FIELDS = {
  args: ["--verbose"],
  shell: "bash",
  async: true,
  asyncRewake: true,
};

function importClaudeHook(hook: Record<string, unknown>) {
  const logger = createMockLogger();
  const hooks = new ClaudecodeHooks({
    relativeDirPath: ".claude",
    relativeFilePath: "settings.json",
    fileContent: JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [hook] }] } }),
  });
  const imported = JSON.parse(hooks.toRulesyncHooks({ logger }).getFileContent());
  return { definition: imported.hooks.preToolUse[0], logger };
}

describe("ClaudecodeHooks.toRulesyncHooks", () => {
  it("threads the logger into the converter so import warnings reach the user", () => {
    const { definition, logger } = importClaudeHook({
      type: "prompt",
      prompt: "Check",
      ...CLAUDE_COMMAND_ONLY_FIELDS,
    });

    for (const field of Object.keys(CLAUDE_COMMAND_ONLY_FIELDS)) {
      expect(definition).not.toHaveProperty(field);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Dropping "${field}" from an imported "prompt" hook`),
      );
    }
  });

  it("keeps the same fields on a command hook", () => {
    const { definition, logger } = importClaudeHook({
      type: "command",
      command: "./run.sh",
      ...CLAUDE_COMMAND_ONLY_FIELDS,
    });

    expect(definition).toMatchObject(CLAUDE_COMMAND_ONLY_FIELDS);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("toolHooksToCanonical with an event named after an Object.prototype member (#2757)", () => {
  it("carries a toString event through as a plain string key", () => {
    const logger = createMockLogger();
    // JSON.parse yields an own enumerable `toString` key, unlike an object
    // literal whose `toString` the lookup map would inherit from
    // Object.prototype.
    const hooks: unknown = JSON.parse(
      JSON.stringify({
        PreToolUse: [{ hooks: [{ type: "command", command: "./guard.sh" }] }],
        toString: [{ hooks: [{ type: "command", command: "./crafted.sh" }] }],
      }),
    );

    const canonical = toolHooksToCanonical({ hooks, converterConfig: BASE_CONFIG, logger });

    expect(canonical.preToolUse).toEqual([{ type: "command", command: "./guard.sh" }]);
    // The unmapped name must fall through verbatim rather than resolving to
    // Object.prototype.toString and landing under its stringified source.
    expect(Object.keys(canonical)).toEqual(["preToolUse", "toString"]);
    expect(canonical["toString"]).toEqual([{ type: "command", command: "./crafted.sh" }]);
  });
});

describe("toolHooksToCanonical with two native names for one canonical event", () => {
  it("appends the second key's hooks instead of overwriting the first", () => {
    const converterConfig: ToolHooksConverterConfig = {
      ...BASE_CONFIG,
      toolToCanonicalEventNames: {
        ...BASE_CONFIG.toolToCanonicalEventNames,
        LegacyStop: "stop",
        Stop: "stop",
      },
    };
    const canonical = toolHooksToCanonical({
      hooks: {
        LegacyStop: [{ hooks: [{ type: "command", command: "./legacy.sh" }] }],
        Stop: [{ hooks: [{ type: "command", command: "./new.sh" }] }],
      },
      converterConfig,
    });

    expect(canonical.stop).toEqual([
      { type: "command", command: "./legacy.sh" },
      { type: "command", command: "./new.sh" },
    ]);
  });
});

describe("timeoutUnit (tool timeouts in milliseconds)", () => {
  const MS_CONFIG: ToolHooksConverterConfig = { ...BASE_CONFIG, timeoutUnit: "milliseconds" };

  it("multiplies the canonical seconds by 1000 on generate", () => {
    const { hook } = emitHook({
      definition: { type: "command", command: "./guard.sh", timeout: 30 },
      converterConfig: MS_CONFIG,
    });

    expect(hook).toEqual({ type: "command", command: "./guard.sh", timeout: 30000 });
  });

  it("rounds a fractional second to whole milliseconds", () => {
    const { hook } = emitHook({
      definition: { type: "command", command: "./guard.sh", timeout: 1.5005 },
      converterConfig: MS_CONFIG,
    });

    expect(hook?.timeout).toBe(1501);
  });

  it("divides the tool milliseconds by 1000 on import", () => {
    const { definition } = importHook({
      hook: { type: "command", command: "./guard.sh", timeout: 5000 },
      converterConfig: MS_CONFIG,
    });

    expect(definition).toEqual({ type: "command", command: "./guard.sh", timeout: 5 });
  });

  it("round-trips whole seconds and settles a fractional second at millisecond precision", () => {
    const roundTrip = (timeout: number) => {
      const { hook } = emitHook({
        definition: { type: "command", command: "./guard.sh", timeout },
        converterConfig: MS_CONFIG,
      });
      const { definition } = importHook({ hook: hook ?? {}, converterConfig: MS_CONFIG });
      return definition?.timeout;
    };

    expect(roundTrip(30)).toBe(30);
    // The generated file holds whole milliseconds, so sub-millisecond
    // precision is lost once and then stable.
    expect(roundTrip(1.5005)).toBe(1.501);
  });

  it("forwards the timeout verbatim when the unit is not set", () => {
    const { hook } = emitHook({
      definition: { type: "command", command: "./guard.sh", timeout: 30 },
      converterConfig: BASE_CONFIG,
    });
    const { definition } = importHook({
      hook: { type: "command", command: "./guard.sh", timeout: 30 },
      converterConfig: BASE_CONFIG,
    });

    expect(hook?.timeout).toBe(30);
    expect(definition?.timeout).toBe(30);
  });
});

describe("importedHookTypeAliases (import-only tool spellings, #3074)", () => {
  const ALIAS_CONFIG: ToolHooksConverterConfig = {
    ...BASE_CONFIG,
    supportedHookTypes: new Set(["command", "http"]),
    importedHookTypeAliases: { https: "http" },
  };

  it("imports an aliased spelling as the canonical type with its payload", () => {
    const { definition } = importHook({
      hook: { type: "https", url: "https://example.com/hook", timeout: 3 },
      converterConfig: ALIAS_CONFIG,
    });

    expect(definition).toEqual({ type: "http", url: "https://example.com/hook", timeout: 3 });
  });

  it("still imports the canonical spelling", () => {
    const { definition } = importHook({
      hook: { type: "http", url: "https://example.com/hook" },
      converterConfig: ALIAS_CONFIG,
    });

    expect(definition).toEqual({ type: "http", url: "https://example.com/hook" });
  });

  it("never emits the alias", () => {
    const { hook } = emitHook({
      definition: { type: "http", url: "https://example.com/hook" },
      converterConfig: ALIAS_CONFIG,
    });

    expect(hook).toEqual({ type: "http", url: "https://example.com/hook" });
  });
});

describe("booleanPassthroughFields events restriction", () => {
  const configWithEvents = (events: ReadonlySet<string>): ToolHooksConverterConfig => ({
    ...BASE_CONFIG,
    booleanPassthroughFields: [{ canonical: "failClosed", tool: "failClosed", events }],
  });

  it("emits and imports the field on a listed event", () => {
    const config = configWithEvents(new Set(["preToolUse"]));
    const emitted = emitHook({
      definition: { type: "command", command: "./guard.sh", failClosed: true },
      converterConfig: config,
    });
    expect(emitted.hook).toMatchObject({ failClosed: true });
    expect(emitted.logger.warn).not.toHaveBeenCalled();

    const imported = importHook({
      hook: { type: "command", command: "./guard.sh", failClosed: true },
      converterConfig: config,
    });
    expect(imported.definition).toMatchObject({ failClosed: true });
    expect(imported.logger.warn).not.toHaveBeenCalled();
  });

  it("drops the field on an unlisted event, warning only for a non-default value", () => {
    const config = configWithEvents(new Set(["stop"]));
    for (const value of [true, false]) {
      const emitted = emitHook({
        definition: { type: "command", command: "./guard.sh", failClosed: value },
        converterConfig: config,
      });
      expect(emitted.hook).not.toHaveProperty("failClosed");

      const imported = importHook({
        hook: { type: "command", command: "./guard.sh", failClosed: value },
        converterConfig: config,
      });
      expect(imported.definition).not.toHaveProperty("failClosed");

      if (value) {
        expect(emitted.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('this tool honours "failClosed" on "stop" only'),
        );
        expect(imported.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('this tool honours it on "stop" only'),
        );
      } else {
        expect(emitted.logger.warn).not.toHaveBeenCalled();
        expect(imported.logger.warn).not.toHaveBeenCalled();
      }
    }
  });
});

describe("eventHookTypes (per-event hook types)", () => {
  const EVENT_CONFIG: ToolHooksConverterConfig = {
    ...BASE_CONFIG,
    supportedEvents: ["preToolUse", "notification"],
    canonicalToToolEventNames: { preToolUse: "PreToolUse", notification: "Notification" },
    toolToCanonicalEventNames: { PreToolUse: "preToolUse", Notification: "notification" },
    supportedHookTypes: new Set(["command", "prompt"]),
    eventHookTypes: { notification: new Set(["command"]) },
    groupPassthroughFields: [{ canonical: "metadata", tool: "metadata" }],
  };

  const emit = ({
    hooks,
    toolOverrideHooks,
    converterConfig = EVENT_CONFIG,
  }: {
    hooks: HooksConfig["hooks"];
    toolOverrideHooks?: HooksConfig["hooks"];
    converterConfig?: ToolHooksConverterConfig;
  }) => {
    const logger = createMockLogger();
    const emitted = canonicalToToolHooks({
      config: { version: 1, hooks },
      toolOverrideHooks,
      converterConfig,
      logger,
    });
    return { emitted, logger };
  };

  it("skips a type the event does not run, deriving group fields from the remaining hooks", () => {
    const { emitted, logger } = emit({
      hooks: {
        notification: [
          { type: "prompt", prompt: "Summarize", metadata: { from: "prompt" } },
          { type: "command", command: "notify.sh", metadata: { from: "command" } },
        ],
        preToolUse: [{ type: "prompt", prompt: "Check" }],
      },
    });

    expect(emitted.Notification).toEqual([
      { metadata: { from: "command" }, hooks: [{ type: "command", command: "notify.sh" }] },
    ]);
    // Events without an entry keep every supported type.
    expect(emitted.PreToolUse).toEqual([{ hooks: [{ type: "prompt", prompt: "Check" }] }]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping a "notification" prompt hook ("Summarize"): this tool does not run prompt hooks on this event (supported types: command).',
      ),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("belongs to the whole matcher group"),
    );
  });

  it("looks a tool-native override key up under its canonical event name", () => {
    const { emitted, logger } = emit({
      hooks: {},
      toolOverrideHooks: { Notification: [{ type: "prompt", prompt: "Summarize" }] },
    });

    expect(emitted).not.toHaveProperty("Notification");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping a "notification" prompt hook'),
    );
  });

  it("keeps the hook with a warning on an event the tool fails closed on", () => {
    const { emitted, logger } = emit({
      hooks: { notification: [{ type: "prompt", prompt: "Summarize", metadata: { k: 1 } }] },
      converterConfig: {
        ...EVENT_CONFIG,
        failClosedEventHookTypeEvents: new Set(["notification"]),
      },
    });

    expect(emitted.Notification).toEqual([
      { metadata: { k: 1 }, hooks: [{ type: "prompt", prompt: "Summarize" }] },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Keeping a "notification" prompt hook ("Summarize") although this tool cannot run prompt hooks on this event',
      ),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Skipping"));
  });

  it("names a skipped http hook by its url without the credentials in it", () => {
    const { emitted, logger } = emit({
      hooks: {
        notification: [
          {
            type: "http",
            url: "https://user:PASSWORD-SECRET@example.com/hook?token=SECRET#SECRET",
          },
        ],
      },
      converterConfig: { ...EVENT_CONFIG, supportedHookTypes: new Set(["command", "http"]) },
    });

    expect(emitted).not.toHaveProperty("Notification");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping a "notification" http hook ("https://***@example.com/hook?…"): this tool does not run http hooks on this event',
      ),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("SECRET"));
  });

  const secretHookUrl = "https://user:PASSWORD-SECRET@example.com/hook?token=SECRET#SECRET";
  const httpConfig: ToolHooksConverterConfig = {
    ...EVENT_CONFIG,
    supportedHookTypes: new Set(["command", "http"]),
  };
  const redactedWarnings: Array<{
    kind: string;
    hooks: HooksConfig["hooks"];
    converterConfig: ToolHooksConverterConfig;
    expected: string;
  }> = [
    {
      kind: "skipped for its when condition",
      hooks: { preToolUse: [{ type: "http", url: secretHookUrl, when: { provider: "x" } }] },
      converterConfig: httpConfig,
      expected:
        'Skipping a "preToolUse" http hook ("https://***@example.com/hook?…"): this tool does not support its "when" condition',
    },
    {
      kind: "skipped for its if condition",
      hooks: { preToolUse: [{ type: "http", url: secretHookUrl, if: "Bash(rm *)" }] },
      converterConfig: { ...httpConfig, skippedWhenFields: ["if"] },
      expected:
        'Skipping a "preToolUse" http hook ("https://***@example.com/hook?…"): this tool does not support its "if" condition',
    },
    {
      kind: "kept on an event the tool fails closed on",
      hooks: { notification: [{ type: "http", url: secretHookUrl }] },
      converterConfig: {
        ...httpConfig,
        failClosedEventHookTypeEvents: new Set(["notification"]),
      },
      expected:
        'Keeping a "notification" http hook ("https://***@example.com/hook?…") although this tool cannot run http hooks on this event',
    },
  ];

  it.each(redactedWarnings)(
    "names an http hook $kind without the credentials in its url",
    ({ hooks, converterConfig, expected }) => {
      const { logger } = emit({ hooks, converterConfig });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(expected));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("SECRET"));
    },
  );
});

describe("buildImportedHooksConfig", () => {
  it("should move non-canonical event keys under the override block", () => {
    const config = buildImportedHooksConfig({
      hooks: {
        preToolUse: [{ type: "command", command: "echo pre" }],
        PostFileSave: [{ type: "command", command: "echo save" }],
      },
      overrideKey: "kiro",
    });

    expect(config).toEqual({
      version: 1,
      hooks: { preToolUse: [{ type: "command", command: "echo pre" }] },
      kiro: { hooks: { PostFileSave: [{ type: "command", command: "echo save" }] } },
    });
  });

  it("should drop reserved event keys with a warning instead of carrying them into the config", () => {
    const logger = createMockLogger();
    // JSON.parse keeps `__proto__` as an own property, as a tool's hooks file
    // would deliver it.
    const hooks = JSON.parse(
      '{"__proto__":[{"type":"command","command":"echo x"}],' +
        '"preToolUse":[{"type":"command","command":"echo pre"}],' +
        '"constructor":[{"type":"command","command":"echo c"}],' +
        '"prototype":[{"type":"command","command":"echo p"}]}',
    ) as HooksConfig["hooks"];

    const config = buildImportedHooksConfig({ hooks, overrideKey: "goose", logger });

    expect(config).toEqual({
      version: 1,
      hooks: { preToolUse: [{ type: "command", command: "echo pre" }] },
    });
    expect(Object.hasOwn(config, "goose")).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(3);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(logger.warn).toHaveBeenCalledWith(
        `Skipping imported goose hooks event "${key}": reserved key names cannot be used as hook events.`,
      );
    }
  });
});

describe("toolHooksToCanonical with a native key spelled like a canonical event", () => {
  it("skips an unmapped canonical-looking key with a warning instead of activating it", () => {
    const logger = createMockLogger();

    const canonical = toolHooksToCanonical({
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command", command: "./guard.sh" }] }],
        // The tool reads `PreToolUse` only, so this key is inert there.
        preToolUse: [{ hooks: [{ type: "command", command: "./inert.sh" }] }],
        // Not an event this tool supports at all.
        sessionStart: [{ hooks: [{ type: "command", command: "./start.sh" }] }],
        // Not a canonical name: kept for the tool's override block.
        PostFileSave: [{ hooks: [{ type: "command", command: "./save.sh" }] }],
      },
      converterConfig: BASE_CONFIG,
      logger,
    });

    expect(canonical).toEqual({
      preToolUse: [{ type: "command", command: "./guard.sh" }],
      PostFileSave: [{ type: "command", command: "./save.sh" }],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping imported hooks event "preToolUse"'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping imported hooks event "sessionStart"'),
    );
  });

  it("keeps a supported event the tool spells like the canonical name", () => {
    const logger = createMockLogger();
    const converterConfig: ToolHooksConverterConfig = {
      supportedEvents: ["preToolUse", "stop"],
      canonicalToToolEventNames: { preToolUse: "PreToolUse" },
      toolToCanonicalEventNames: { PreToolUse: "preToolUse" },
      projectDirVar: "",
    };

    const canonical = toolHooksToCanonical({
      hooks: { stop: [{ hooks: [{ type: "command", command: "./stop.sh" }] }] },
      converterConfig,
      logger,
    });

    expect(canonical).toEqual({ stop: [{ type: "command", command: "./stop.sh" }] });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("toolHooksToCanonical with real converter configs", () => {
  it.each([
    ["codexcli", CODEXCLI_CONVERTER_CONFIG],
    ["factorydroid", FACTORYDROID_CONVERTER_CONFIG],
  ])(
    "keeps the native SessionStart of %s and skips camelCase sessionStart",
    (_, converterConfig) => {
      const logger = createMockLogger();

      const canonical = toolHooksToCanonical({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "./native.sh" }] }],
          sessionStart: [{ hooks: [{ type: "command", command: "./inert.sh" }] }],
        },
        converterConfig,
        logger,
      });

      expect(canonical).toEqual({
        sessionStart: [{ type: "command", command: "./native.sh" }],
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipping imported hooks event "sessionStart"'),
      );
    },
  );
});

describe("toolHooksToCanonical with a matcher that is not a string", () => {
  const hooks = {
    PreToolUse: [
      { matcher: ["exec", "edit"], hooks: [{ type: "command", command: "list.sh" }] },
      { matcher: 123, hooks: [{ type: "command", command: "number.sh" }] },
      { hooks: [{ type: "command", command: "none.sh" }] },
    ],
  };

  it("skips the group with a warning when the tool does not import list matchers", () => {
    const logger = createMockLogger();
    const canonical = toolHooksToCanonical({ hooks, converterConfig: BASE_CONFIG, logger });

    expect(canonical.preToolUse).toEqual([{ type: "command", command: "none.sh" }]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("its matcher is not a string"),
    );
  });

  it("joins a list matcher when the tool imports list matchers", () => {
    const logger = createMockLogger();
    const canonical = toolHooksToCanonical({
      hooks,
      converterConfig: { ...BASE_CONFIG, importsListMatcher: true },
      logger,
    });

    expect(canonical.preToolUse).toEqual([
      { type: "command", command: "list.sh", matcher: "exec|edit" },
      { type: "command", command: "none.sh" },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});

describe("canonicalToToolHooks with override keys", () => {
  const CONFIG: ToolHooksConverterConfig = {
    supportedEvents: ["preToolUse", "stop"],
    canonicalToToolEventNames: { preToolUse: "PreToolUse", stop: "Stop" },
    toolToCanonicalEventNames: { PreToolUse: "preToolUse", Stop: "stop", OldStop: "stop" },
    projectDirVar: "",
    supportedHookTypes: new Set(["command", "prompt"]),
    noMatcherEvents: new Set(["stop"]),
    booleanPassthroughFields: [
      { canonical: "failClosed", tool: "failClosed", events: new Set(["preToolUse"]) },
    ],
  };
  const emit = (toolOverrideHooks: HooksConfig["hooks"]) => {
    const logger = createMockLogger();
    const hooks = canonicalToToolHooks({
      config: { version: 1, hooks: { preToolUse: [{ command: "shared.sh" }] } },
      toolOverrideHooks,
      converterConfig: CONFIG,
      logger,
    });
    return { hooks, warnings: logger.warn.mock.calls.map(([message]) => String(message)) };
  };

  it("reads a native key as its canonical event, keeping the event's fields and matcher rules", () => {
    const { hooks, warnings } = emit({
      PreToolUse: [{ command: "native.sh", failClosed: true }],
      Stop: [{ command: "stop.sh", matcher: "x" }],
    });

    expect(hooks).toEqual({
      PreToolUse: [{ hooks: [{ type: "command", command: "native.sh", failClosed: true }] }],
      Stop: [{ hooks: [{ type: "command", command: "stop.sh" }] }],
    });
    expect(warnings).toEqual([expect.stringContaining('matcher "x" on "stop" hook')]);
  });

  it.each([
    { order: "canonical key first", keys: ["preToolUse", "PreToolUse"] },
    { order: "native key first", keys: ["PreToolUse", "preToolUse"] },
  ])("merges both spellings of an event with a warning ($order)", ({ keys }) => {
    const { hooks, warnings } = emit(
      Object.fromEntries(keys.map((key) => [key, [{ command: `${key}.sh` }]])),
    );

    expect(hooks.PreToolUse).toEqual([
      {
        hooks: [
          { type: "command", command: "preToolUse.sh" },
          { type: "command", command: "PreToolUse.sh" },
        ],
      },
    ]);
    expect(warnings).toEqual([expect.stringContaining('holds both "preToolUse" and "PreToolUse"')]);
  });

  it("writes other native keys as they are and drops a canonical name the tool does not have", () => {
    const { hooks } = emit({
      OldStop: [{ command: "old.sh" }],
      FutureEvent: [{ command: "future.sh" }],
      queryEnd: [{ command: "never.sh" }],
    });

    expect(Object.keys(hooks)).toEqual(["PreToolUse", "OldStop", "FutureEvent"]);
  });

  it.each([
    { name: "an empty list", override: { preToolUse: [] } },
    { name: "an empty list under the native name", override: { PreToolUse: [] } },
    { name: "hooks the tool cannot take", override: { PreToolUse: [{ type: "http", url: "u" }] } },
  ] as { name: string; override: HooksConfig["hooks"] }[])(
    "warns once when $name leaves an event without the shared hooks",
    ({ override }) => {
      const { hooks, warnings } = emit(override);

      expect(hooks).toEqual({});
      expect(warnings).toEqual([
        expect.stringContaining('replaces the shared hooks on "preToolUse" and leaves no hook'),
      ]);
    },
  );

  it("does not warn about an emptied event the shared block has no usable hook on", () => {
    const logger = createMockLogger();
    canonicalToToolHooks({
      config: { version: 1, hooks: { preToolUse: [{ type: "http", url: "u" }] } },
      toolOverrideHooks: { preToolUse: [], stop: [] },
      converterConfig: CONFIG,
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("writes no command on a prompt hook and skips one without a prompt", () => {
    const { hooks, warnings } = emit({
      stop: [{ type: "prompt", prompt: "Done?", command: "stray.sh" }, { type: "prompt" }],
    });

    expect(hooks.Stop).toEqual([{ hooks: [{ type: "prompt", prompt: "Done?" }] }]);
    expect(warnings).toEqual([
      expect.stringContaining('Skipping a "stop" prompt hook with no "prompt"'),
    ]);
  });
});
