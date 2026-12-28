import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Config } from "../config/config.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import type { FeatureProcessor } from "../types/feature-processor.js";
import type { RulesyncFile } from "../types/rulesync-file.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { withFallbackLoggerTarget, WarningCollectingLogger } from "../utils/logger.js";
import { resolveToolOutputRoot } from "../utils/tool-output-root.js";
import type { DoctorDiagnostic } from "./doctor.js";

/**
 * The enforcement features whose conversion warnings doctor reports: the ones
 * that carry restrictions (blocking hooks, deny/ask rules) a target may drop
 * or weaken while still writing a valid-looking file.
 */
type EnforcementFeature = "hooks" | "permissions";

/**
 * Collects the warnings a conversion raises and nothing else. Errors are left
 * to `generate`, which fails the run on them; doctor only relays warnings, so
 * a source that does not load must not print a stray error line here.
 */
class ConversionWarningLogger extends WarningCollectingLogger {
  override error(_message: string | Error, _code?: string, ..._args: unknown[]): void {}
}

const FEATURE_PROCESSORS: Record<
  EnforcementFeature,
  {
    getToolTargets: (params: { global: boolean }) => ToolTarget[];
    create: (params: {
      config: Config;
      outputRoot: string;
      toolTarget: ToolTarget;
      logger: ConversionWarningLogger;
    }) => FeatureProcessor;
  }
> = {
  hooks: {
    getToolTargets: ({ global }) => HooksProcessor.getToolTargets({ global }),
    create: ({ config, outputRoot, toolTarget, logger }) =>
      new HooksProcessor({
        outputRoot,
        inputRoots: config.getInputRoots(),
        toolTarget,
        global: config.getGlobal(),
        dryRun: true,
        preserveUnownedHooks: config.getPreserveUnownedHooks(),
        logger,
      }),
  },
  permissions: {
    getToolTargets: ({ global }) => PermissionsProcessor.getToolTargets({ global }),
    create: ({ config, outputRoot, toolTarget, logger }) =>
      new PermissionsProcessor({
        outputRoot,
        inputRoots: config.getInputRoots(),
        toolTarget,
        global: config.getGlobal(),
        dryRun: true,
        logger,
      }),
  },
};

const REMEDIES: Record<EnforcementFeature, string> = {
  hooks:
    "The generated hooks file for this target may not carry the restriction exactly as written. Rewrite the hook with an event, type or field the target supports (a target-specific override block, where the target has one), or enforce it outside the tool (CI, branch protection, a sandbox).",
  permissions:
    "The generated permissions for this target may not carry the rule exactly as written. Rewrite it with an action or pattern the target supports (a target-specific override block, where the target has one), or enforce it outside the tool (CI, branch protection, a sandbox).",
};

/**
 * Load the feature's rulesync source once, through its own discarded logger,
 * so a warning about the source tree itself (such as a hooks file shadowed
 * across input roots, which `generate` reports already) is not passed off as a
 * loss on one target. The loaded file does not depend on the target; `toolTarget`
 * only satisfies the processor's constructor.
 */
async function loadSource({
  config,
  feature,
  toolTarget,
}: {
  config: Config;
  feature: EnforcementFeature;
  toolTarget: ToolTarget;
}): Promise<RulesyncFile[]> {
  const logger = new ConversionWarningLogger({ verbose: false, silent: true });
  return await withFallbackLoggerTarget({
    logger,
    operation: async () => {
      try {
        return await FEATURE_PROCESSORS[feature]
          .create({ config, outputRoot: process.cwd(), toolTarget, logger })
          .loadRulesyncFiles();
      } catch {
        return [];
      }
    },
  });
}

/**
 * Run the conversion `generate` performs for one target into `outputRoot`, in
 * memory, and return the warnings it raised, or `undefined` when it throws (a
 * source that fails to convert fails `generate` itself, which reports why).
 * Nothing is written: only the converter runs, never the writer.
 */
async function convertCollectingWarnings({
  config,
  feature,
  toolTarget,
  outputRoot,
  rulesyncFiles,
}: {
  config: Config;
  feature: EnforcementFeature;
  toolTarget: ToolTarget;
  outputRoot: string;
  rulesyncFiles: RulesyncFile[];
}): Promise<string[] | undefined> {
  const logger = new ConversionWarningLogger({ verbose: false, silent: true });
  // Converters that have no logger threaded through warn via `fallbackLogger`;
  // pointing it here keeps those warnings in the report too, with a warn-once
  // scope of their own so one conversion's warning does not silence another's.
  return await withFallbackLoggerTarget({
    logger,
    operation: async () => {
      try {
        await FEATURE_PROCESSORS[feature]
          .create({ config, outputRoot, toolTarget, logger })
          .convertRulesyncFilesToToolFiles(rulesyncFiles);
        return logger.getWarnings();
      } catch {
        return undefined;
      }
    },
  });
}

/**
 * The trailing count a collecting logger adds once its budget is spent. It is
 * not a converter warning of its own.
 */
const OMITTED_WARNINGS_LINE = /^… and \d+ more warning\(s\) not reported$/;

/**
 * The warnings converting into `outputRoot` raises that come from the source
 * rather than from the tool files already there.
 *
 * The conversion runs twice: into the real output root, exactly as `generate`
 * would (reading, never writing, the existing tool files), and into one that
 * does not exist, as on a first `generate`. Only a warning both raise is kept.
 * One raised only into the real root is about the files on disk (hooks kept by
 * `preserveUnownedHooks`, a malformed existing settings file), which no change
 * to the source would silence; one raised only into the empty root is
 * suppressed by a setting already on disk (such as Codex's
 * `features.network_proxy`), so `generate` does not raise it either. The empty
 * root's path is rewritten to the real one before comparing, so a warning that
 * names the file it writes still matches.
 */
async function collectSourceConversionWarnings({
  config,
  feature,
  toolTarget,
  outputRoot,
  rulesyncFiles,
}: {
  config: Config;
  feature: EnforcementFeature;
  toolTarget: ToolTarget;
  outputRoot: string;
  rulesyncFiles: RulesyncFile[];
}): Promise<string[]> {
  let realRoot: string;
  try {
    realRoot = resolveToolOutputRoot({
      outputRoot,
      toolTarget,
      feature,
      global: config.getGlobal(),
    });
  } catch {
    // An unusable home override (such as a bad `HERMES_HOME`) fails
    // `generate` for this target, which names it.
    return [];
  }
  const emptyRoot = join(tmpdir(), `rulesync-doctor-${randomUUID()}`);
  const common = { config, feature, toolTarget, rulesyncFiles };
  const realWarnings = await convertCollectingWarnings({ ...common, outputRoot: realRoot });
  if (realWarnings === undefined || realWarnings.length === 0) return [];
  const emptyWarnings = await convertCollectingWarnings({ ...common, outputRoot: emptyRoot });
  if (emptyWarnings === undefined) return [];
  // The path may appear raw or JSON-quoted (backslashes doubled on Windows).
  const jsonQuoted = (path: string) => JSON.stringify(path).slice(1, -1);
  const fromSource = new Set(
    emptyWarnings.map((warning) =>
      warning
        .replaceAll(emptyRoot, realRoot)
        .replaceAll(jsonQuoted(emptyRoot), jsonQuoted(realRoot)),
    ),
  );
  return realWarnings.filter(
    (warning) => fromSource.has(warning) && !OMITTED_WARNINGS_LINE.test(warning),
  );
}

/**
 * `withToolTargetPrefix` starts converter warnings with "For <target>: ";
 * the diagnostic names the target already.
 */
function withoutTargetPrefix({ warning, toolTarget }: { warning: string; toolTarget: string }) {
  const prefix = `For ${toolTarget}: `;
  return warning.startsWith(prefix) ? warning.slice(prefix.length) : warning;
}

/**
 * Report the warnings `generate` raises while converting the canonical hooks
 * and permissions for each configured target (#4105): an event, hook type,
 * matcher, per-hook field, `ask` tier or pattern the target cannot express is
 * dropped or weakened there, yet the generated file still looks valid. Doctor
 * runs the same converters in memory, so `doctor --strict` can fail CI on such
 * a loss, and the warning text is the converter's own: there is no separate
 * capability table to drift from it.
 *
 * Only targets `generate` writes the feature for are checked (the config
 * enables the target with the feature on, and the target supports it in the
 * current scope), in each of the target's output roots. Warnings caused by
 * the tool files already on disk, or about the source tree itself, are left
 * out (see {@link collectSourceConversionWarnings}); a warning repeated across
 * a target's output roots is reported once; a source that does not load or
 * convert is left to `generate`, which fails on it.
 *
 * This is a static audit of what the conversion keeps: a hook or rule that
 * converts without a warning is not thereby proven to run or be enforced by
 * the tool at runtime.
 */
export async function checkEnforcementConversionWarnings({
  config,
  toDisplayPath,
}: {
  config: Config;
  toDisplayPath: (absolutePath: string) => string;
}): Promise<DoctorDiagnostic[]> {
  const diagnostics: DoctorDiagnostic[] = [];
  for (const feature of ["hooks", "permissions"] as const) {
    const supported = new Set(
      FEATURE_PROCESSORS[feature].getToolTargets({ global: config.getGlobal() }),
    );
    const toolTargets = config
      .getTargets()
      .filter((target) => supported.has(target) && config.getFeatures(target).includes(feature));
    const [firstTarget] = toolTargets;
    if (firstTarget === undefined) continue;
    const rulesyncFiles = await loadSource({ config, feature, toolTarget: firstTarget });
    const [source] = rulesyncFiles;
    if (source === undefined) continue;
    const file = toDisplayPath(source.getFilePath());

    for (const toolTarget of toolTargets) {
      const seen = new Set<string>();
      for (const outputRoot of config.getOutputRoots(toolTarget)) {
        const warnings = await collectSourceConversionWarnings({
          config,
          feature,
          toolTarget,
          outputRoot,
          rulesyncFiles,
        });
        for (const warning of warnings) {
          if (seen.has(warning)) continue;
          seen.add(warning);
          diagnostics.push({
            severity: "warning",
            code: `${feature}/conversion-warning`,
            file,
            message: `Converting ${feature} for '${toolTarget}': ${withoutTargetPrefix({ warning, toolTarget })}`,
            hint: REMEDIES[feature],
          });
        }
      }
    }
  }
  return diagnostics;
}
