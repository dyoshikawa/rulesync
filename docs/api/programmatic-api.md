# Programmatic API

Rulesync can be used as a library in your Node.js/TypeScript projects. The `generate`, `watch`, `importFromTool`, and `convertFromTool` functions are available as named exports.

```typescript
import { convertFromTool, generate, importFromTool, watch } from "rulesync";

// Generate configurations
const result = await generate({
  targets: ["claudecode", "cursor"],
  features: ["rules", "mcp"],
});
console.log(`Generated ${result.rulesCount} rules, ${result.mcpCount} MCP configs`);

// Import existing tool configurations into .rulesync/
const importResult = await importFromTool({
  target: "claudecode",
  features: ["rules", "commands"],
});
console.log(`Imported ${importResult.rulesCount} rules`);
// Does not throw for a tool file that would not load, so check for one.
for (const { reason, features } of importResult.loadFailures ?? []) {
  console.error(`Not fully imported (${features.join(", ")}): ${reason}`);
}

// Convert configurations between AI tools without writing intermediate .rulesync/ files
try {
  const convertResult = await convertFromTool({
    from: "claudecode",
    to: ["cursor", "copilot"],
    features: ["rules"],
  });
  console.log(`Converted ${convertResult.rulesCount} rule file(s)`);
} catch (error) {
  // Thrown when `from` is empty, `to` is empty, `to` includes `from`,
  // or a write fails. A source file that cannot be parsed does not throw:
  // it is listed in `convertResult.loadFailures`. Printing the message is
  // enough: the error object also carries a `cause`. For a parse failure
  // that is the parser's error, which the API reduces to its reason and
  // line/column before rethrowing, so it no longer quotes the file.
  console.error("convert failed:", error instanceof Error ? error.message : error);
}

// Regenerate with the project configuration whenever a source file changes.
const handle = await watch({
  run: () => generate(),
  onError: (event) => console.error(`watch ${event.kind} error:`, event.error),
});

process.once("SIGINT", () => handle.close());
```

## `generate(options?)`

Generates configuration files for the specified targets and features.

| Option              | Type           | Default             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | -------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `targets`           | `ToolTarget[]` | from config file    | Tools to generate configurations for                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `features`          | `Feature[]`    | from config file    | Features to generate                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `outputRoots`       | `string[]`     | `[process.cwd()]`   | Output root directories to generate files into                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `inputRoots`        | `string[]`     | `[<cwd>/.rulesync]` | Ordered list of rulesync source-tree directories (e.g. `.rulesync`, `.rulesync.local`). Each entry is a source tree itself — no `.rulesync/` join is applied. The first root is required; later roots are optional overlays and may be absent. Output still goes to each `outputRoots` entry; only the input source root is redirected. Later entries override earlier ones for the same relative source path. Cannot be combined with `inputRoot`. Mirrors the CLI's `--input-roots`. |
| `inputRoot`         | `string`       | `process.cwd()`     | **Deprecated.** PARENT directory of a `.rulesync/` source tree; kept as a backward-compatibility alias that expands internally to `inputRoots: [join(inputRoot, ".rulesync")]`. Prefer `inputRoots` and point it directly at your source tree(s). Cannot be combined with `inputRoots`. Mirrors the CLI's `--input-root`.                                                                                                                                                              |
| `configPath`        | `string`       | auto-detected       | Path to `rulesync.jsonc`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `verbose`           | `boolean`      | `false`             | Enable verbose logging                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `silent`            | `boolean`      | `true`              | Suppress all output                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `delete`            | `boolean`      | from config file    | Delete existing files before generating                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `global`            | `boolean`      | `false`             | Generate global (user scope) configurations                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `simulateCommands`  | `boolean`      | `false`             | Generate simulated commands                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `simulateSubagents` | `boolean`      | `false`             | Generate simulated subagents                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `simulateSkills`    | `boolean`      | `false`             | Generate simulated skills                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `dryRun`            | `boolean`      | `false`             | Show changes without writing files                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `check`             | `boolean`      | `false`             | Exit with code 1 if files are not up to date                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `diff`              | `boolean`      | `false`             | With `check` or `dryRun`, also return what would change in each file as `diffs`                                                                                                                                                                                                                                                                                                                                                                                                        |

> **Unreadable sources do not throw here.** Unlike the CLI, which exits
> non-zero, `generate()` resolves and reports the problem on the result:
> `sourceLoadFailed` is `true` and `sourceLoadFailedFeatures` names the features
> whose `.rulesync/` source could not be read. Their counts are `0`, exactly like
> a feature that had nothing to write, so check the flag rather than the counts
> before treating a run as successful. (Those features also keep their existing
> generated files: `delete` skips their orphan sweep.)

> **Skipped targets do not throw either.** A target you named that cannot render
> a feature you named is skipped with a warning, and the result lists each one
> in `skippedTargets` (skips that came only from a `*` wildcard or from the default features are left out) as `{ target, feature, reason }`. A target
> you named that renders nothing at all is listed once, without a `feature`: an unknown one, one without an output root in the object form of the
> configuration file's `outputRoots`, or a plugin packaging target with `global: true`. `unknownFeatures` lists the selected features that do not
> exist. The CLI's `--strict` option turns either non-empty list into a non-zero exit; check both yourself before treating a run as complete.

With `diff: true` and `check` or `dryRun`, the result's `diffs` lists what would
change in each file, as `{ path, diff }` entries sorted by path. The diffs are
file content, so they can include secrets.
[Dry Run](../guide/dry-run.md#--diff) says which files are only named; the
options `global: true`, `outputRoots` and `inputRoots` count like the flags
there. The `FileDiff` type describes an entry.

With `delete: true`, the result's `deletedPathsByFeature` lists what the orphan
sweep deleted — or, with `dryRun` or `check`, would delete — per feature, as
`{ path, kind }` entries (`kind` is `"file"` or `"directory"`, `path` is
relative to the output root and sorted). It also lists, with or without
`delete`, the files a write removed instead of writing them: a shared
configuration file Rulesync took its last content out of, and a file whose
presence alone changes the tool's behavior left with an empty payload. Those
removals are not counted in the `*Count`/`*Paths` fields, which list writes.
A feature that deleted nothing is absent. A file or directory the sweep could
not delete (`EACCES`, say) is not listed there: it is warned about, and
`hasFailedRemoval` is `true` (so is `hasDiff`, since the outputs are not up to
date). `refusedPathsByFeature` lists, per
feature and sorted, the files whose write was refused with a warning (the
project-root `AGENTS.md` while its Codex review section markers are malformed,
or a path that leads out of the output root through a symbolic link, for example): they are left as they are although they are not what the run
would make them, so `hasDiff` is `true` (and `check` fails) on them. Each path
names the file the way its warning does: relative to the working directory
when the file is inside it, absolute otherwise, so the same file under two
output roots is listed for each. A feature that refused nothing is absent.
`keyOperationsByFeature` lists, the same way but regardless of
`delete`, the keys of a shared configuration file (`.codex/config.toml`,
`.claude/settings.json`, …) that a write added or changed (`action: "write"`)
or removed (`action: "delete"`), as `{ action, path, key, keyPath }` entries
sorted by path and then key path. `keyPath` names the key as segments from the
document root and `key` is its first segment: a top-level key Rulesync owns
outright is listed whole (`[key]`), and a key it merges into with the user's
entries (the `permissions` block of `.claude/settings.json`) at the deepest key
the write touches (`["permissions", "deny"]`). The CLI's `--json` output turns these and the written paths
into a versioned `plan`; see [CLI Commands](../reference/cli-commands.md).

## `watch(options)`

Runs your async function when [watched sources or configuration files](../reference/cli-commands.md#watch-mode) change. `await watch(options)` returns a `WatchHandle` once the initial scan finishes. To generate on startup too, call `generate()` before `watch()`. It rejects, without starting any watcher, when the first input root is missing.

| Option       | Type       | Default          | Description                                                                                                                                                                              |
| ------------ | ---------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`        | function   | (required)       | Receives `{ triggers, signal }`: the distinct absolute paths that changed, and an `AbortSignal` aborted by `handle.close()`. Runs never overlap; edits during a run queue one follow-up. |
| `onError`    | function   | (required)       | Receives `{ kind: "run", error, triggers }` if `run` rejects or `{ kind: "filesystem", error, directory }` for a filesystem error. Watching continues afterwards.                        |
| `debounceMs` | `number`   | `300`            | Milliseconds to wait after the last change before calling `run`.                                                                                                                         |
| `inputRoots` | `string[]` | from config file | Source directories to watch, resolved as in `generate()`. The deprecated `inputRoot` is not accepted: pass `inputRoots: [join(inputRoot, ".rulesync")]` instead.                         |
| `configPath` | `string`   | auto-detected    | Path to `rulesync.jsonc`.                                                                                                                                                                |

- **Pass the same inputs to `generate()`.** `watch` only decides when `run` is called; it does not hand its options to `run`. With a custom `configPath` or `inputRoots`, give `generate()` the same values (`run: () => generate({ configPath, inputRoots })`); `run: () => generate()` only matches the defaults.
- **The watched paths are fixed at startup.** Editing the configuration file triggers `run`, but a change to `inputRoots` or to where the configuration file lives takes effect only after you close the handle and call `watch()` again.
- **`onError` should not throw.** An error it throws is logged to stderr and otherwise ignored, so watching continues.
- **Trigger paths are raw.** They are passed as the filesystem reports them; strip control characters before printing them to a terminal.

`await handle.close()` stops watching, discards pending changes, aborts the active run's `signal`, and resolves once the file watchers have shut down and the active run has finished. Called from inside `run`, it does not wait for that run (which would wait on itself). The same holds for a call from work `run` started without awaiting it, such as a timer or an un-awaited promise, while that run is still active: `close()` can resolve before the run ends there, so await such work inside `run` if you need the run finished first. A `run` that ignores `signal` and never settles keeps a `close()` called from elsewhere pending.

## `importFromTool(options)`

Imports existing tool configurations into `.rulesync/` directory.

| Option       | Type         | Default          | Description                                                   |
| ------------ | ------------ | ---------------- | ------------------------------------------------------------- |
| `target`     | `ToolTarget` | (required)       | Tool to import configurations from                            |
| `features`   | `Feature[]`  | from config file | Features to import                                            |
| `configPath` | `string`     | auto-detected    | Path to `rulesync.jsonc`                                      |
| `verbose`    | `boolean`    | `false`          | Enable verbose logging                                        |
| `silent`     | `boolean`    | `true`           | Suppress all output                                           |
| `global`     | `boolean`    | `false`          | Import global (user scope) configurations into `~/.rulesync/` |

The promise also resolves when a tool file is there but cannot be loaded, such as a malformed `.claude/settings.json`: the other files are imported, and the result has a `loadFailures` list with the `reason` of each failure, which names the file, and the `features` that are incomplete because of it. The key is absent when every file loaded. Check it, as the CLI exits with code 1 in this case. Other errors, such as an existing `.rulesync/permissions.jsonc` that is invalid, still reject the promise.

## `convertFromTool(options)`

Converts configuration files between AI tools without writing intermediate `.rulesync/` files to disk. The result holds the number of files per feature, and in `refusedPathsByFeature` the files whose write was refused with a warning, per feature as in the result of `generate()`: they are left as they are, which the CLI exits 1 on.

Source files that are there but cannot be loaded do not reject the promise either: they are listed in `loadFailures`, as in the result of [`importFromTool()`](#importfromtool-options), and the rest is converted.

| Option       | Type           | Default       | Description                                                                                 |
| ------------ | -------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `from`       | `ToolTarget`   | (required)    | Source tool to convert configurations from                                                  |
| `to`         | `ToolTarget[]` | (required)    | Destination tools to convert to                                                             |
| `features`   | `Feature[]`    | `["*"]`       | Features to convert. Matches CLI behavior and overrides any `features` in `rulesync.jsonc`. |
| `configPath` | `string`       | auto-detected | Path to `rulesync.jsonc`                                                                    |
| `verbose`    | `boolean`      | `false`       | Enable verbose logging                                                                      |
| `silent`     | `boolean`      | `true`        | Suppress all output                                                                         |
| `global`     | `boolean`      | `false`       | Convert global (user scope) configurations                                                  |
| `dryRun`     | `boolean`      | `false`       | Show changes without writing files                                                          |
