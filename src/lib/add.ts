import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline/promises";

import { applyEdits, modify, type FormattingOptions } from "jsonc-parser";

import { ConfigResolver, parseConfigFileContent } from "../config/config-resolver.js";
import {
  ConfigFileSchema,
  getSourceTransport,
  type SourceEntry,
  SourceEntrySchema,
} from "../config/config.js";
import {
  RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH,
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_LOCAL_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH,
  RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH,
} from "../constants/rulesync-paths.js";
import {
  assertDirectoryIfExists,
  assertTreeContainsNoSymlinks,
  assertWritablePathInsideRoot,
  directoryExists,
  ensureDir,
  fileExists,
  pathEscapesRoot,
  readFileContent,
  readFileContentOrNull,
  resolvePath,
  writeFileContent,
} from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import * as v from "../utils/valibot.js";
import { createFeatureScaffold, parseScaffoldFeatureKeyword } from "./feature-scaffold.js";
import { ALLOWED_NPM_TOKEN_ENV_NAMES_HINT, isAllowedNpmTokenEnvName } from "./npm-client.js";
import { normalizeNpmSourceKey } from "./npm-sources-lock.js";
import { redactSourceForLog } from "./source-credentials.js";
import { formatInstalledCounts } from "./sources-artifacts.js";
import { normalizeSourceKey } from "./sources-lock.js";
import {
  getInstalledSourceFileNames,
  getInstalledSourceSkillNames,
  resolveAndFetchSources,
} from "./sources.js";

export type AddCommandOptions = {
  source: string;
  skills?: string[];
  rules?: string[];
  commands?: string[];
  subagents?: string[];
  transport?: SourceEntry["transport"];
  ref?: string;
  path?: string;
  rulesPath?: string;
  commandsPath?: string;
  subagentsPath?: string;
  registry?: string;
  tokenEnv?: string;
  token?: string;
  configPath?: string;
  name?: string;
  force?: boolean;
  verbose?: boolean;
  silent?: boolean;
  confirmOverwrite?: (relativeFilePath: string) => Promise<boolean>;
};

const SOURCE_ENTRY_KEYS = [
  "source",
  "skills",
  "rules",
  "commands",
  "subagents",
  "transport",
  "ref",
  "path",
  "rulesPath",
  "commandsPath",
  "subagentsPath",
  "registry",
  "tokenEnv",
  "agent",
  "scope",
] as const satisfies ReadonlyArray<keyof SourceEntry>;

/**
 * The directories a source install writes fetched files into, with the name
 * each is backed up under. Listed here rather than taken from `sources.ts`,
 * which the tests replace wholesale.
 */
const CURATED_DIRS = [
  { relativeDirPath: RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH, backupName: "curated-skills" },
  { relativeDirPath: RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH, backupName: "curated-rules" },
  { relativeDirPath: RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, backupName: "curated-commands" },
  {
    relativeDirPath: RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH,
    backupName: "curated-subagents",
  },
] as const;

type InstallSnapshot = {
  backupRoot: string;
  /** The backup names of the curated directories that existed. */
  existingCuratedDirs: string[];
  sourcesLockContent: string | null;
  npmSourcesLockContent: string | null;
};

function assertSourceHasNoEmbeddedCredentials(source: string): void {
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(source)) {
    return;
  }
  const url = new URL(source);
  if (url.username !== "" || url.password !== "") {
    throw new Error(
      "Source URLs must not contain credentials. Use an environment variable, credential helper, or SSH authentication instead.",
    );
  }
}

async function createInstallSnapshot({
  projectRoot,
  manifestContent,
}: {
  projectRoot: string;
  manifestContent: string;
}): Promise<InstallSnapshot> {
  const backupRoot = await mkdtemp(join(projectRoot, ".rulesync-add-backup-"));
  const existingCuratedDirs: string[] = [];
  for (const { relativeDirPath, backupName } of CURATED_DIRS) {
    const curatedPath = join(projectRoot, relativeDirPath);
    if (await directoryExists(curatedPath)) {
      await cp(curatedPath, join(backupRoot, backupName), { recursive: true });
      existingCuratedDirs.push(backupName);
    }
  }
  const sourcesLockContent = await readFileContentOrNull(
    join(projectRoot, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH),
  );
  const npmSourcesLockContent = await readFileContentOrNull(
    join(projectRoot, RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH),
  );
  await writeFileContent(join(backupRoot, "manifest.jsonc"), manifestContent);
  if (sourcesLockContent !== null) {
    await writeFileContent(
      join(backupRoot, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH),
      sourcesLockContent,
    );
  }
  if (npmSourcesLockContent !== null) {
    await writeFileContent(
      join(backupRoot, RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH),
      npmSourcesLockContent,
    );
  }
  return {
    backupRoot,
    existingCuratedDirs,
    sourcesLockContent,
    npmSourcesLockContent,
  };
}

async function restoreFile({ path, content }: { path: string; content: string | null }) {
  if (content === null) {
    await rm(path, { force: true });
    return;
  }
  await writeFileContent(path, content);
}

async function restoreInstallSnapshot({
  projectRoot,
  snapshot,
}: {
  projectRoot: string;
  snapshot: InstallSnapshot;
}): Promise<void> {
  await Promise.all(
    CURATED_DIRS.map(({ relativeDirPath }) =>
      rm(join(projectRoot, relativeDirPath), { recursive: true, force: true }),
    ),
  );
  for (const { relativeDirPath, backupName } of CURATED_DIRS) {
    if (snapshot.existingCuratedDirs.includes(backupName)) {
      await cp(join(snapshot.backupRoot, backupName), join(projectRoot, relativeDirPath), {
        recursive: true,
      });
    }
  }
  await restoreFile({
    path: join(projectRoot, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH),
    content: snapshot.sourcesLockContent,
  });
  await restoreFile({
    path: join(projectRoot, RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH),
    content: snapshot.npmSourcesLockContent,
  });
}

async function rollbackAdd({
  configPath,
  originalContent,
  projectRoot,
  snapshot,
}: {
  configPath: string;
  originalContent: string;
  projectRoot: string;
  snapshot: InstallSnapshot;
}): Promise<void> {
  await Promise.all([
    writeFileContent(configPath, originalContent),
    restoreInstallSnapshot({ projectRoot, snapshot }),
  ]);
}

function sourceIdentity(entry: SourceEntry): string {
  const transport = getSourceTransport(entry);
  const normalizedSource =
    transport === "npm" ? normalizeNpmSourceKey(entry.source) : normalizeSourceKey(entry.source);
  const lockfileKind = transport === "npm" ? "npm" : "git";
  return `${lockfileKind}:${normalizedSource}`;
}

function sourceEntriesEqual(left: SourceEntry, right: SourceEntry): boolean {
  return SOURCE_ENTRY_KEYS.every((key) => {
    const leftValue = left[key];
    const rightValue = right[key];
    if (Array.isArray(leftValue) && Array.isArray(rightValue)) {
      return (
        leftValue.length === rightValue.length &&
        leftValue.every((value, index) => value === rightValue[index])
      );
    }
    return leftValue === rightValue;
  });
}

function detectFormattingOptions(content: string): FormattingOptions {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const indentedLine = content.match(/^(\s+)["}]/m)?.[1] ?? "  ";
  const insertSpaces = !indentedLine.includes("\t");
  return {
    eol,
    insertSpaces,
    tabSize: insertSpaces ? indentedLine.length : 1,
  };
}

function buildSourceEntry(options: AddCommandOptions): SourceEntry {
  assertSourceHasNoEmbeddedCredentials(options.source);
  // `install` refuses any other name, so do not write a config it cannot use.
  if (options.tokenEnv !== undefined && !isAllowedNpmTokenEnvName(options.tokenEnv)) {
    throw new Error(
      `--token-env "${options.tokenEnv}" is not allowed. ${ALLOWED_NPM_TOKEN_ENV_NAMES_HINT}`,
    );
  }
  return v.parse(SourceEntrySchema, {
    source: options.source,
    skills: options.skills,
    rules: options.rules,
    commands: options.commands,
    subagents: options.subagents,
    transport: options.transport,
    ref: options.ref,
    path: options.path,
    rulesPath: options.rulesPath,
    commandsPath: options.commandsPath,
    subagentsPath: options.subagentsPath,
    registry: options.registry,
    tokenEnv: options.tokenEnv,
  });
}

/**
 * Which features the added source must resolve to at least one item of: each
 * one it selects, and every skill when it selects nothing at all.
 */
function getRequiredResolutions(sourceEntry: SourceEntry) {
  const selectsOtherFeature =
    sourceEntry.rules !== undefined ||
    sourceEntry.commands !== undefined ||
    sourceEntry.subagents !== undefined;
  return {
    requireResolvedSkills: sourceEntry.skills !== undefined || !selectsOtherFeature,
    requireResolvedRules: sourceEntry.rules !== undefined,
    requireResolvedCommands: sourceEntry.commands !== undefined,
    requireResolvedSubagents: sourceEntry.subagents !== undefined,
  };
}

function hasSourceOnlyOptions(options: AddCommandOptions): boolean {
  return [
    options.skills,
    options.rules,
    options.commands,
    options.subagents,
    options.transport,
    options.ref,
    options.path,
    options.rulesPath,
    options.commandsPath,
    options.subagentsPath,
    options.registry,
    options.tokenEnv,
    options.token,
    options.configPath,
  ].some((value) => value !== undefined);
}

async function promptForOverwrite(relativeFilePath: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      `Refusing to overwrite ${relativeFilePath} in non-interactive mode. Re-run with --force to replace it.`,
    );
  }

  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`Overwrite ${relativeFilePath}? [y/N] `);
    return /^(?:y|yes)$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

async function addFeatureScaffold({
  logger,
  options,
}: {
  logger: Logger;
  options: AddCommandOptions;
}): Promise<void> {
  const feature = parseScaffoldFeatureKeyword(options.source);
  if (!feature) {
    throw new Error("--name and --force are only valid when adding a Rulesync feature file.");
  }

  const scaffold = createFeatureScaffold({ feature, name: options.name });
  const projectRoot = process.cwd();
  let relativeFilePath = scaffold.relativeFilePath;
  for (const candidateRelativeFilePath of scaffold.candidateRelativeFilePaths) {
    if (await fileExists(join(projectRoot, candidateRelativeFilePath))) {
      relativeFilePath = candidateRelativeFilePath;
      break;
    }
  }
  const targetPath = join(projectRoot, relativeFilePath);
  await assertWritablePathInsideRoot({ rootPath: projectRoot, targetPath });

  if ((await fileExists(targetPath)) && !options.force) {
    if (logger.jsonMode || logger.silent) {
      throw new Error(
        `Refusing to prompt before overwriting ${relativeFilePath} in JSON or silent mode. Re-run with --force to replace it.`,
      );
    }
    const confirmed = await (options.confirmOverwrite ?? promptForOverwrite)(relativeFilePath);
    if (!confirmed) {
      logger.info(`Kept ${relativeFilePath} unchanged.`);
      if (logger.jsonMode) {
        logger.captureData("created", []);
        logger.captureData("skipped", [relativeFilePath]);
      }
      return;
    }
  }

  await assertWritablePathInsideRoot({ rootPath: projectRoot, targetPath });
  await ensureDir(dirname(targetPath));
  await assertWritablePathInsideRoot({ rootPath: projectRoot, targetPath });
  await writeFileContent(targetPath, scaffold.content);
  logger.success(`Created ${relativeFilePath}`);
  if (logger.jsonMode) {
    logger.captureData("created", [relativeFilePath]);
    logger.captureData("skipped", []);
  }
}

async function handleFeatureScaffoldRequest({
  logger,
  options,
}: {
  logger: Logger;
  options: AddCommandOptions;
}): Promise<boolean> {
  const feature = parseScaffoldFeatureKeyword(options.source);
  const sourceOnlyOptions = hasSourceOnlyOptions(options);
  const scaffoldOnlyOptions = options.name !== undefined || options.force === true;

  if (feature && scaffoldOnlyOptions && sourceOnlyOptions) {
    throw new Error(
      "Feature scaffold options (--name, --force) cannot be combined with declarative source options.",
    );
  }
  if ((feature && !sourceOnlyOptions) || scaffoldOnlyOptions) {
    await addFeatureScaffold({ logger, options });
    return true;
  }
  return false;
}

function parseConfigContent(content: string, configPath: string) {
  return v.parse(ConfigFileSchema, parseConfigFileContent({ content, filePath: configPath }));
}

export async function addCommand(logger: Logger, options: AddCommandOptions): Promise<void> {
  if (await handleFeatureScaffoldRequest({ logger, options })) {
    return;
  }

  const projectRoot = process.cwd();
  const relativeConfigPath = options.configPath ?? RULESYNC_CONFIG_RELATIVE_FILE_PATH;
  const configPath = resolvePath(relativeConfigPath, projectRoot);

  if (!(await fileExists(configPath))) {
    throw new Error(
      `Configuration file not found: ${relativeConfigPath}. Run 'rulesync init' first or pass --config.`,
    );
  }

  const realProjectRoot = await realpath(projectRoot);
  const realConfigPath = await realpath(configPath);
  const relativeRealConfigPath = relative(realProjectRoot, realConfigPath);
  if (pathEscapesRoot(relativeRealConfigPath)) {
    throw new Error(
      `Configuration file must resolve inside the project root: ${relativeConfigPath}.`,
    );
  }

  const sourceEntry = buildSourceEntry(options);
  const curatedPaths = CURATED_DIRS.map(({ relativeDirPath }) =>
    join(projectRoot, relativeDirPath),
  );
  await Promise.all([
    ...curatedPaths.map((targetPath) =>
      assertWritablePathInsideRoot({ rootPath: projectRoot, targetPath }),
    ),
    assertWritablePathInsideRoot({
      rootPath: projectRoot,
      targetPath: join(projectRoot, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH),
    }),
    assertWritablePathInsideRoot({
      rootPath: projectRoot,
      targetPath: join(projectRoot, RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH),
    }),
  ]);
  await Promise.all(curatedPaths.map((curatedPath) => assertDirectoryIfExists(curatedPath)));
  for (const curatedPath of curatedPaths) {
    if (await directoryExists(curatedPath)) {
      await assertTreeContainsNoSymlinks(curatedPath);
    }
  }
  const originalContent = await readFileContent(configPath);
  const parsedConfig = parseConfigContent(originalContent, relativeConfigPath);
  const existingSources = parsedConfig.sources ?? [];
  const identity = sourceIdentity(sourceEntry);

  if (existingSources.some((entry) => sourceIdentity(entry) === identity)) {
    throw new Error(
      `Source "${redactSourceForLog(sourceEntry.source)}" is already declared in ${relativeConfigPath}. Edit the existing entry to change its options.`,
    );
  }

  const configBeforeEdit = await ConfigResolver.resolve(
    {
      configPath,
      verbose: options.verbose,
      silent: options.silent,
    },
    { logger },
  );
  if (configBeforeEdit.getSources().some((entry) => sourceIdentity(entry) === identity)) {
    throw new Error(
      `Source "${redactSourceForLog(sourceEntry.source)}" is already declared in the effective configuration. Edit the existing entry to change its options.`,
    );
  }
  const reservedSkillNames = await getInstalledSourceSkillNames({
    sources: configBeforeEdit.getSources(),
    projectRoot,
    logger,
  });
  const [reservedRuleNames, reservedCommandNames, reservedSubagentNames] = await Promise.all(
    (["rules", "commands", "subagents"] as const).map((feature) =>
      getInstalledSourceFileNames({
        sources: configBeforeEdit.getSources(),
        projectRoot,
        feature,
        logger,
      }),
    ),
  );

  const editPath =
    parsedConfig.sources === undefined ? ["sources"] : ["sources", existingSources.length];
  const editValue = parsedConfig.sources === undefined ? [sourceEntry] : sourceEntry;
  const formattingOptions = detectFormattingOptions(originalContent);
  const edits = modify(originalContent, editPath, editValue, { formattingOptions });
  let updatedContent = applyEdits(originalContent, edits);
  if (!updatedContent.endsWith("\n")) {
    updatedContent += formattingOptions.eol;
  }

  // Validate the complete edited document before replacing the user's file.
  parseConfigContent(updatedContent, relativeConfigPath);
  const snapshot = await createInstallSnapshot({ projectRoot, manifestContent: originalContent });
  let cleanupSnapshot = true;
  try {
    await writeFileContent(configPath, updatedContent);
    const config = await ConfigResolver.resolve(
      {
        configPath,
        verbose: options.verbose,
        silent: options.silent,
      },
      { logger },
    );
    const sources = config.getSources();
    if (!sources.some((entry) => sourceEntriesEqual(entry, sourceEntry))) {
      throw new Error(
        `${join(dirname(configPath), RULESYNC_LOCAL_CONFIG_RELATIVE_FILE_PATH)} overrides sources from ${relativeConfigPath}. Add the source to the overriding config or remove its sources key.`,
      );
    }

    const result = await resolveAndFetchSources({
      sources: [sourceEntry],
      projectRoot,
      options: {
        token: options.token,
        updateSources: true,
        preserveUnlistedLockEntries: true,
        declaredSources: sources,
        ...getRequiredResolutions(sourceEntry),
        reservedSkillNames,
        reservedRuleNames,
        reservedCommandNames,
        reservedSubagentNames,
      },
      logger,
    });

    if (logger.jsonMode) {
      logger.captureData("source", redactSourceForLog(sourceEntry.source));
      logger.captureData("configPath", relativeConfigPath);
      logger.captureData("sourcesProcessed", result.sourcesProcessed);
      logger.captureData("skillsFetched", result.fetchedSkillCount);
      logger.captureData("rulesFetched", result.fetchedRuleCount);
      logger.captureData("commandsFetched", result.fetchedCommandCount);
      logger.captureData("subagentsFetched", result.fetchedSubagentCount);
      logger.captureData("failedSourceCount", result.failedSourceCount);
    }

    if (result.failedSourceCount > 0) {
      throw new Error(
        `Failed to install ${result.failedSourceCount} of ${result.sourcesProcessed} source(s); restored ${relativeConfigPath}. See the log above for details.`,
      );
    }

    logger.success(
      `Added "${redactSourceForLog(sourceEntry.source)}" to ${relativeConfigPath} and installed ${formatInstalledCounts(result)}.`,
    );
  } catch (error) {
    try {
      await rollbackAdd({ configPath, originalContent, projectRoot, snapshot });
    } catch (rollbackError) {
      cleanupSnapshot = false;
      // oxlint-disable-next-line preserve-caught-error -- AggregateError retains both the operation and rollback failures.
      throw new AggregateError(
        [error, rollbackError],
        `Failed to roll back the add operation. Recovery snapshot retained at ${snapshot.backupRoot}.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    if (cleanupSnapshot) {
      await rm(snapshot.backupRoot, { recursive: true, force: true });
    }
  }
}
