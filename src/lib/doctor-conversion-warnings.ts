import type { Config } from "../config/config.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import type { FeatureProcessor } from "../types/feature-processor.js";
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
 * Run the conversion `generate` performs for one target and output root, in
 * memory, and return the warnings it raised together with the source file it
 * read. Nothing is written: only the converter runs, never the writer.
 */
async function collectConversionWarnings({
  config,
  feature,
  toolTarget,
  outputRoot,
}: {
  config: Config;
  feature: EnforcementFeature;
  toolTarget: ToolTarget;
  outputRoot: string;
}): Promise<{ sourceFilePath: string; warnings: string[] } | undefined> {
  const logger = new ConversionWarningLogger({ verbose: false, silent: true });
  // Converters that have no logger threaded through warn via `fallbackLogger`;
  // pointing it here keeps those warnings in the report too, with a warn-once
  // scope of their own so one target's warning does not silence another's.
  return await withFallbackLoggerTarget({
    logger,
    operation: async () => {
      try {
        const processor = FEATURE_PROCESSORS[feature].create({
          config,
          outputRoot: resolveToolOutputRoot({
            outputRoot,
            toolTarget,
            global: config.getGlobal(),
          }),
          toolTarget,
          logger,
        });
        const rulesyncFiles = await processor.loadRulesyncFiles();
        const [source] = rulesyncFiles;
        if (source === undefined) return undefined;
        await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
        return { sourceFilePath: source.getFilePath(), warnings: logger.getWarnings() };
      } catch {
        // A source or tool file that fails to convert fails `generate` itself,
        // which reports why.
        return undefined;
      }
    },
  });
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
 * current scope). A warning repeated across output roots, or raised for the
 * source file rather than for one target, is reported once.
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
    const seen = new Set<string>();
    for (const toolTarget of config.getTargets()) {
      if (!supported.has(toolTarget) || !config.getFeatures(toolTarget).includes(feature)) {
        continue;
      }
      for (const outputRoot of config.getOutputRoots(toolTarget)) {
        const result = await collectConversionWarnings({
          config,
          feature,
          toolTarget,
          outputRoot,
        });
        if (result === undefined) continue;
        for (const warning of result.warnings) {
          if (seen.has(warning)) continue;
          seen.add(warning);
          diagnostics.push({
            severity: "warning",
            code: `${feature}/conversion-warning`,
            file: toDisplayPath(result.sourceFilePath),
            message: `Converting ${feature} for '${toolTarget}': ${warning}`,
            hint: REMEDIES[feature],
          });
        }
      }
    }
  }
  return diagnostics;
}
