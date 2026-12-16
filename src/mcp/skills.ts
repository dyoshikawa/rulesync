import { basename, dirname, join } from "node:path";

import { SKILL_FILE_NAME } from "../constants/general.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { RulesyncSkill, type RulesyncSkillFrontmatter } from "../features/skills/rulesync-skill.js";
import { AiDirFile } from "../types/ai-dir.js";
import { stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import {
  checkPathTraversal,
  directoryExists,
  ensureDir,
  listSubdirectoryNames,
  tryRemoveDirectory,
  writeFileBuffer,
  writeFileContent,
} from "../utils/file.js";
import { stringifyFrontmatter } from "../utils/frontmatter.js";
import { ConsoleLogger } from "../utils/logger.js";
import { resetRunWarningState } from "../utils/warned-once.js";
import { assertEntryCountWithinLimit, assertEntrySizeWithinLimit } from "./entry-limits.js";
import {
  assertNoSymlinkInFeaturePath,
  assertNoSymlinkInFeatureTree,
  isFeatureSymlinkRefusal,
} from "./feature-symlinks.js";

const logger = new ConsoleLogger({ verbose: false, silent: true });

/**
 * Encoding of the `body` field of an other file in the MCP API.
 * `utf-8` keeps text files human readable, `base64` preserves binary files byte for byte.
 */
type McpSkillFileEncoding = "utf-8" | "base64";

/**
 * Type for other files in MCP API (string-based for easier AI agent use)
 */
type McpSkillFile = {
  name: string;
  body: string;
  encoding?: McpSkillFileEncoding;
};

/**
 * Whether the buffer survives a UTF-8 round-trip without losing any byte.
 * Buffers that do not (e.g. images) must be transported as base64.
 */
function isUtf8RoundTrippable(fileBuffer: Buffer): boolean {
  return fileBuffer.equals(Buffer.from(fileBuffer.toString("utf-8"), "utf-8"));
}

/**
 * Convert AiDirFile to McpSkillFile
 */
function aiDirFileToMcpSkillFile(file: AiDirFile): McpSkillFile {
  const encoding: McpSkillFileEncoding = isUtf8RoundTrippable(file.fileBuffer) ? "utf-8" : "base64";

  return {
    name: file.relativeFilePathToDirPath,
    body: file.fileBuffer.toString(encoding),
    encoding,
  };
}

/**
 * Decode the body of an other file according to its declared encoding.
 * Base64 bodies are validated because Buffer.from silently drops invalid characters.
 */
function decodeMcpSkillFileBody(file: McpSkillFile): Buffer {
  const encoding = file.encoding ?? "utf-8";

  if (encoding === "utf-8") {
    return Buffer.from(file.body, "utf-8");
  }

  const fileBuffer = Buffer.from(file.body, "base64");
  // Node accepts both the standard and the URL-safe alphabet, and padding is optional,
  // so normalize the input before comparing it with the canonical re-encoding.
  const normalizedBody = file.body
    .replaceAll(/\s/g, "")
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .replaceAll(/=+$/g, "");
  if (fileBuffer.toString("base64").replaceAll(/=+$/g, "") !== normalizedBody) {
    throw new Error(`Invalid base64 body for other file ${file.name}: expected canonical base64`);
  }

  return fileBuffer;
}

/**
 * Convert McpSkillFile to AiDirFile
 */
function mcpSkillFileToAiDirFile(file: McpSkillFile): AiDirFile {
  return {
    relativeFilePathToDirPath: file.name,
    fileBuffer: decodeMcpSkillFileBody(file),
  };
}

/**
 * Extract directory name from relative path
 * @example ".rulesync/skills/my-skill" -> "my-skill"
 */
function extractDirName(relativeDirPathFromCwd: string): string {
  const dirName = basename(relativeDirPathFromCwd);
  if (!dirName) {
    throw new Error(`Invalid path: ${relativeDirPathFromCwd}`);
  }
  return dirName;
}

/**
 * Tool to list all skills from .rulesync/skills/\*\/SKILL.md
 */
async function listSkills(): Promise<
  Array<{
    relativeDirPathFromCwd: string;
    frontmatter: RulesyncSkillFrontmatter;
  }>
> {
  // The MCP server outlives a single call, and the diagnostics a skill read
  // reports are reported once per run; without this, only the first listing of
  // a session would say what it refused to carry.
  resetRunWarningState();

  const skillsDir = join(process.cwd(), RULESYNC_SKILLS_RELATIVE_DIR_PATH);

  // A project that has not created any skill yet is the ordinary case, not a
  // read failure: reading the directory reports that as an error, and this
  // logger prints an error however quiet it is asked to be.
  if (!(await directoryExists(skillsDir))) {
    return [];
  }

  try {
    // Find all skill directories (directories containing SKILL.md). Read rather
    // than globbed, so a name holding a backslash is the name on disk and not
    // the two-segment path a glob rewrites it into.
    const dirNames = await listSubdirectoryNames(skillsDir);

    const skills = await Promise.all(
      dirNames.map(async (dirName) => {
        try {
          // A skill holding a symbolic link is not listed: `get` would refuse it.
          await assertNoSymlinkInFeatureTree({
            featureDirPath: skillsDir,
            dirPath: join(skillsDir, dirName),
          });
          // Read the skill using RulesyncSkill
          const skill = await RulesyncSkill.fromDir({
            dirName,
          });

          const frontmatter = skill.getFrontmatter();

          return {
            relativeDirPathFromCwd: join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, dirName),
            frontmatter,
          };
        } catch (error) {
          if (isFeatureSymlinkRefusal(error)) {
            logger.debug(
              `Skipping skill directory ${stripControlCharacters(dirName)}: ` +
                stripControlCharacters(formatError(error)),
            );
            return null;
          }
          // The name is stripped in both halves of the line: the error carries
          // the same name back, and a control character left in either can
          // erase the line and pass what follows off as rulesync's own output.
          logger.error(
            `Failed to read skill directory ${stripControlCharacters(dirName)}: ` +
              stripControlCharacters(formatError(error)),
          );
          return null;
        }
      }),
    );

    // Filter out null values (failed reads)
    return skills.filter((skill): skill is NonNullable<typeof skill> => skill !== null);
  } catch (error) {
    logger.error(
      `Failed to read skills directory (${RULESYNC_SKILLS_RELATIVE_DIR_PATH}): ${formatError(error)}`,
    );
    return [];
  }
}

/**
 * Tool to get detailed information about a specific skill
 */
async function getSkill({ relativeDirPathFromCwd }: { relativeDirPathFromCwd: string }): Promise<{
  relativeDirPathFromCwd: string;
  frontmatter: RulesyncSkillFrontmatter;
  body: string;
  otherFiles: McpSkillFile[];
}> {
  checkPathTraversal({
    relativePath: relativeDirPathFromCwd,
    intendedRootDir: process.cwd(),
  });

  const dirName = extractDirName(relativeDirPathFromCwd);
  const skillsDir = join(process.cwd(), RULESYNC_SKILLS_RELATIVE_DIR_PATH);

  try {
    // Every file of the skill is returned to the caller, so none of them may
    // be a symbolic link leading elsewhere.
    await assertNoSymlinkInFeatureTree({
      featureDirPath: skillsDir,
      dirPath: join(skillsDir, dirName),
    });
    const skill = await RulesyncSkill.fromDir({
      dirName,
    });

    return {
      relativeDirPathFromCwd: join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, dirName),
      frontmatter: skill.getFrontmatter(),
      body: skill.getBody(),
      otherFiles: skill.getOtherFiles().map(aiDirFileToMcpSkillFile),
    };
  } catch (error) {
    throw new Error(
      `Failed to read skill directory ${relativeDirPathFromCwd}: ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Tool to create or update a skill (upsert operation)
 */
async function putSkill({
  relativeDirPathFromCwd,
  frontmatter,
  body,
  otherFiles = [],
}: {
  relativeDirPathFromCwd: string;
  frontmatter: RulesyncSkillFrontmatter;
  body: string;
  otherFiles?: McpSkillFile[];
}): Promise<{
  relativeDirPathFromCwd: string;
  frontmatter: RulesyncSkillFrontmatter;
  body: string;
  otherFiles: McpSkillFile[];
}> {
  checkPathTraversal({
    relativePath: relativeDirPathFromCwd,
    intendedRootDir: process.cwd(),
  });

  const dirName = extractDirName(relativeDirPathFromCwd);

  // Convert McpSkillFile to AiDirFile for RulesyncSkill (also validates base64 bodies)
  const aiDirFiles = otherFiles.map(mcpSkillFileToAiDirFile);

  // Check file size constraint, measured in bytes so binary other files are counted accurately
  const estimatedSize =
    Buffer.byteLength(JSON.stringify(frontmatter), "utf-8") +
    Buffer.byteLength(body, "utf-8") +
    aiDirFiles.reduce(
      (acc, file) => acc + file.relativeFilePathToDirPath.length + file.fileBuffer.byteLength,
      0,
    );
  assertEntrySizeWithinLimit({ label: "Skill", estimatedSize, path: relativeDirPathFromCwd });

  try {
    // Check skill count constraint
    const existingSkills = await listSkills();
    const isUpdate = existingSkills.some(
      (skill) => skill.relativeDirPathFromCwd === join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, dirName),
    );

    assertEntryCountWithinLimit({
      plural: "skills",
      dirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
      existingCount: existingSkills.length,
      isUpdate,
    });

    // Create a new RulesyncSkill instance for validation
    const skill = new RulesyncSkill({
      outputRoot: process.cwd(),
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
      dirName,
      frontmatter,
      body,
      otherFiles: aiDirFiles,
      validate: true,
    });

    const skillsDir = join(process.cwd(), RULESYNC_SKILLS_RELATIVE_DIR_PATH);
    const skillDirPath = join(skillsDir, dirName);
    const skillFilePath = join(skillDirPath, SKILL_FILE_NAME);
    const otherFileWrites = aiDirFiles.map((file) => {
      const fileName = file.relativeFilePathToDirPath;
      // Validate file path to prevent path traversal
      checkPathTraversal({
        relativePath: fileName,
        intendedRootDir: skillDirPath,
      });
      return { file, filePath: join(skillDirPath, fileName) };
    });

    // Refuse a symbolic link a cloned repository planted in the skill before
    // anything is written, so a refusal never leaves a partial update behind.
    // Each write is checked again right before it happens, and before its
    // `mkdir -p`, which would otherwise create a directory through a link.
    const assertWritable = async (targetPath: string) =>
      await assertNoSymlinkInFeaturePath({ featureDirPath: skillsDir, targetPath });
    for (const targetPath of [
      skillDirPath,
      skillFilePath,
      ...otherFileWrites.map(({ filePath }) => filePath),
    ]) {
      await assertWritable(targetPath);
    }

    // Ensure skill directory exists
    await assertWritable(skillDirPath);
    await ensureDir(skillDirPath);

    // Write the SKILL.md file
    await assertWritable(skillFilePath);
    await writeFileContent(skillFilePath, stringifyFrontmatter(body, frontmatter));

    // Write other files byte for byte so binary files are not corrupted
    for (const { file, filePath } of otherFileWrites) {
      await assertWritable(filePath);
      // Ensure subdirectory exists if file has path separators
      const fileDir = dirname(filePath);
      if (fileDir !== skillDirPath) {
        await ensureDir(fileDir);
      }
      await writeFileBuffer(filePath, file.fileBuffer);
    }

    return {
      relativeDirPathFromCwd: join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, dirName),
      frontmatter: skill.getFrontmatter(),
      body: skill.getBody(),
      otherFiles: skill.getOtherFiles().map(aiDirFileToMcpSkillFile),
    };
  } catch (error) {
    throw new Error(
      `Failed to write skill directory ${relativeDirPathFromCwd}: ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Tool to delete a skill
 */
async function deleteSkill({
  relativeDirPathFromCwd,
}: {
  relativeDirPathFromCwd: string;
}): Promise<{
  relativeDirPathFromCwd: string;
}> {
  checkPathTraversal({
    relativePath: relativeDirPathFromCwd,
    intendedRootDir: process.cwd(),
  });

  const dirName = extractDirName(relativeDirPathFromCwd);
  const skillDirPath = join(process.cwd(), RULESYNC_SKILLS_RELATIVE_DIR_PATH, dirName);

  try {
    // Check if skill directory exists before attempting to delete
    if (await directoryExists(skillDirPath)) {
      // `removeDirectory` would swallow a failure and report the skill as
      // deleted; the error is reported instead.
      const removeError = await tryRemoveDirectory(skillDirPath);
      if (removeError !== undefined) throw removeError;
    }

    return {
      relativeDirPathFromCwd: join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, dirName),
    };
  } catch (error) {
    throw new Error(
      `Failed to delete skill directory ${relativeDirPathFromCwd}: ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Tool definitions for skill-related operations
 */
export const skillTools = {
  listSkills: {
    execute: async () => {
      const skills = await listSkills();
      const output = { skills };
      return JSON.stringify(output, null, 2);
    },
  },
  getSkill: {
    execute: async (args: { relativeDirPathFromCwd: string }) => {
      const result = await getSkill({ relativeDirPathFromCwd: args.relativeDirPathFromCwd });
      return JSON.stringify(result, null, 2);
    },
  },
  putSkill: {
    execute: async (args: {
      relativeDirPathFromCwd: string;
      frontmatter: RulesyncSkillFrontmatter;
      body: string;
      otherFiles?: McpSkillFile[];
    }) => {
      const result = await putSkill({
        relativeDirPathFromCwd: args.relativeDirPathFromCwd,
        frontmatter: args.frontmatter,
        body: args.body,
        otherFiles: args.otherFiles,
      });
      return JSON.stringify(result, null, 2);
    },
  },
  deleteSkill: {
    execute: async (args: { relativeDirPathFromCwd: string }) => {
      const result = await deleteSkill({ relativeDirPathFromCwd: args.relativeDirPathFromCwd });
      return JSON.stringify(result, null, 2);
    },
  },
} as const;
