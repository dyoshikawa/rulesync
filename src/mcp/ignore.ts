import { join } from "node:path";

import {
  RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
  RULESYNC_IGNORE_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { formatError } from "../utils/error.js";
import { ensureDir, readFileContent, tryRemoveFile, writeFileContent } from "../utils/file.js";
import { assertNoSymlinkInFeaturePath } from "./feature-symlinks.js";

const maxIgnoreFileSizeBytes = 100 * 1024; // 100KB

/**
 * Tool to get the content of .rulesync/.aiignore file
 */
async function getIgnoreFile(): Promise<{
  relativePathFromCwd: string;
  content: string;
}> {
  const ignoreFilePath = join(process.cwd(), RULESYNC_AIIGNORE_RELATIVE_FILE_PATH);

  try {
    await assertNoSymlinkInFeaturePath({
      featureDirPath: join(process.cwd(), RULESYNC_RELATIVE_DIR_PATH),
      targetPath: ignoreFilePath,
    });
    const content = await readFileContent(ignoreFilePath);

    return {
      relativePathFromCwd: RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
      content,
    };
  } catch (error) {
    throw new Error(
      `Failed to read ignore file (${RULESYNC_AIIGNORE_RELATIVE_FILE_PATH}): ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Tool to create or update the .rulesync/.aiignore file (upsert operation)
 */
async function putIgnoreFile({ content }: { content: string }): Promise<{
  relativePathFromCwd: string;
  content: string;
}> {
  const ignoreFilePath = join(process.cwd(), RULESYNC_AIIGNORE_RELATIVE_FILE_PATH);

  // Check file size constraint
  const contentSizeBytes = Buffer.byteLength(content, "utf8");
  if (contentSizeBytes > maxIgnoreFileSizeBytes) {
    throw new Error(
      `Ignore file size ${contentSizeBytes} bytes exceeds maximum ${maxIgnoreFileSizeBytes} bytes (100KB) for ${RULESYNC_AIIGNORE_RELATIVE_FILE_PATH}`,
    );
  }

  try {
    // Ensure parent directory exists (should be cwd, but just to be safe)
    await ensureDir(process.cwd());

    // Write the file, never through a symbolic link a cloned repository planted
    await assertNoSymlinkInFeaturePath({
      featureDirPath: join(process.cwd(), RULESYNC_RELATIVE_DIR_PATH),
      targetPath: ignoreFilePath,
    });
    await writeFileContent(ignoreFilePath, content);

    return {
      relativePathFromCwd: RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
      content,
    };
  } catch (error) {
    throw new Error(
      `Failed to write ignore file (${RULESYNC_AIIGNORE_RELATIVE_FILE_PATH}): ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Tool to delete the .rulesyncignore (legacy) and .rulesync/.aiignore (recommended) files
 */
async function deleteIgnoreFile(): Promise<{
  relativePathFromCwd: string;
}> {
  const aiignorePath = join(process.cwd(), RULESYNC_AIIGNORE_RELATIVE_FILE_PATH);
  const legacyIgnorePath = join(process.cwd(), RULESYNC_IGNORE_RELATIVE_FILE_PATH);

  try {
    // Attempt to remove both files. A file that does not exist is not an
    // error; any other failure to remove one is propagated.
    const removeErrors = await Promise.all([
      tryRemoveFile(aiignorePath),
      tryRemoveFile(legacyIgnorePath),
    ]);
    const removeError = removeErrors.find((error) => error !== undefined);
    if (removeError !== undefined) throw removeError;

    return {
      // Keep the historical return shape — point to the recommended file path
      // for backward compatibility.
      relativePathFromCwd: RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
    };
  } catch (error) {
    throw new Error(
      `Failed to delete ignore files (${RULESYNC_AIIGNORE_RELATIVE_FILE_PATH}, ${RULESYNC_IGNORE_RELATIVE_FILE_PATH}): ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Tool definitions for ignore-related operations
 */
export const ignoreTools = {
  getIgnoreFile: {
    execute: async () => {
      const result = await getIgnoreFile();
      return JSON.stringify(result, null, 2);
    },
  },
  putIgnoreFile: {
    execute: async (args: { content: string }) => {
      const result = await putIgnoreFile({ content: args.content });
      return JSON.stringify(result, null, 2);
    },
  },
  deleteIgnoreFile: {
    execute: async () => {
      const result = await deleteIgnoreFile();
      return JSON.stringify(result, null, 2);
    },
  },
} as const;
