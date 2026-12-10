import { join, relative, resolve } from "node:path";

import { OMP_CONFIG_FILE_NAME, OMP_DIR, OMP_GLOBAL_DIR } from "../constants/omp-paths.js";
import type { PiLayout } from "../constants/pi-paths.js";
import type { SharedWritePath } from "../lib/shared-file-derive.js";
import { checkPathTraversal, getHomeDirectory } from "./file.js";
import { getToolRulesyncOutputRoot } from "./tool-home.js";

/**
 * The environment variables oh-my-pi reads to place its agent directory, in
 * the order they are consulted. Named together in error messages, since any of
 * them can move the global output.
 */
export const OMP_AGENT_DIR_ENV_VARS = [
  "OMP_PROFILE",
  "PI_PROFILE",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
] as const;

// Upstream `PROFILE_NAME_RE` and `WINDOWS_RESERVED_BASENAME_RE` in
// `packages/utils/src/dirs.ts`.
const OMP_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

/**
 * Normalize a profile name the way oh-my-pi's `normalizeProfileName` does:
 * blank and the literal `default` select the default profile (`undefined`),
 * and a name oh-my-pi would refuse throws, since `omp` exits with "Invalid OMP
 * profile" instead of starting with it.
 */
function normalizeOmpProfileName({
  profile,
  envVar,
}: {
  profile: string | undefined;
  envVar: string;
}): string | undefined {
  const normalized = profile?.trim();
  if (!normalized || normalized === "default") return undefined;
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.endsWith(".") ||
    !OMP_PROFILE_NAME_RE.test(normalized) ||
    WINDOWS_RESERVED_BASENAME_RE.test(normalized)
  ) {
    throw new Error(
      `Invalid ${envVar} ${JSON.stringify(profile)}: oh-my-pi accepts only profile names matching ${OMP_PROFILE_NAME_RE.source} that are not "." or "..", do not end with ".", and are not a Windows reserved device name, so it would not start with this value.`,
    );
  }
  return normalized;
}

/**
 * The agent directory oh-my-pi reads its user configuration from, when the
 * environment moves it away from the default `~/.omp/agent`; `undefined` when
 * the default applies.
 *
 * Mirrors `getAgentDir()` in oh-my-pi's `packages/utils/src/dirs.ts`:
 *
 * - `PI_CONFIG_DIR` renames the home-relative config root (default `.omp`).
 * - A named profile (`OMP_PROFILE`, or the legacy `PI_PROFILE` only when
 *   `OMP_PROFILE` is undefined) uses `~/<config root>/profiles/<name>/agent`
 *   and ignores `PI_CODING_AGENT_DIR`.
 * - Otherwise `PI_CODING_AGENT_DIR` names the agent directory itself (resolved
 *   against the working directory, as `path.resolve` does upstream), unless it
 *   is exactly the agent directory of the `PI_PROFILE` profile — a value a
 *   parent `omp` process propagates, which upstream does not treat as an
 *   override.
 *
 * The XDG redirects upstream applies on Linux and macOS move only data, state
 * and cache directories, never the agent configuration rulesync writes.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/v19.4.8/packages/utils/src/dirs.ts
 */
export function getOmpAgentDir(): string | undefined {
  const ompProfileEnv = process.env.OMP_PROFILE;
  const piProfileEnv = process.env.PI_PROFILE;
  const agentDirEnv = process.env.PI_CODING_AGENT_DIR;
  const configDirEnv = process.env.PI_CONFIG_DIR;
  if (!ompProfileEnv?.trim() && !piProfileEnv?.trim() && !agentDirEnv && !configDirEnv) {
    return undefined;
  }

  const configRoot = join(getHomeDirectory(), configDirEnv || OMP_DIR);
  const profileAgentDir = (profile: string) => join(configRoot, "profiles", profile, "agent");
  const defaultAgentDir = resolve(getHomeDirectory(), OMP_GLOBAL_DIR);

  const profile =
    ompProfileEnv !== undefined
      ? normalizeOmpProfileName({ profile: ompProfileEnv, envVar: "OMP_PROFILE" })
      : normalizeOmpProfileName({ profile: piProfileEnv, envVar: "PI_PROFILE" });

  let agentDir: string;
  if (profile) {
    agentDir = profileAgentDir(profile);
  } else {
    // Upstream reads `PI_PROFILE` here without failing on a bad value.
    let piProfile: string | undefined;
    try {
      piProfile = normalizeOmpProfileName({ profile: piProfileEnv, envVar: "PI_PROFILE" });
    } catch {
      piProfile = undefined;
    }
    const isProfileDerived = piProfile !== undefined && agentDirEnv === profileAgentDir(piProfile);
    agentDir = agentDirEnv && !isProfileDerived ? agentDirEnv : join(configRoot, "agent");
  }

  const resolved = resolve(agentDir);
  // The agent directory owns everything beneath it (`AGENTS.md`, `rules/`,
  // `skills/`, `extensions/`, `config.yml`), so the home directory itself
  // would scatter those files — and the `--delete` sweep — across the home.
  if (resolved === resolve(getHomeDirectory())) {
    throw new Error(
      `Invalid oh-my-pi agent directory from ${OMP_AGENT_DIR_ENV_VARS.join(" / ")}: it resolves to the home directory itself. Point PI_CODING_AGENT_DIR at a subdirectory such as "~/.omp/agent".`,
    );
  }
  return resolved === defaultAgentDir ? undefined : resolved;
}

/**
 * Map a canonical global `.omp/agent/...` path onto the directory rulesync
 * actually writes.
 *
 * Project scope, and global scope without an override, keep the path as-is.
 * When the environment moves the agent directory, that directory becomes the
 * output root, so the `.omp/agent` prefix is stripped:
 * `.omp/agent/skills` becomes `skills` beneath it.
 */
export function getOmpRelativeDirPath({
  global,
  relativeDirPath,
}: {
  global: boolean;
  relativeDirPath: string;
}): string {
  if (!global || !getOmpAgentDir()) return relativeDirPath;

  const relativePath = relative(OMP_GLOBAL_DIR, relativeDirPath);
  try {
    // The input is checked as well as the de-prefixed result: `relative()`
    // normalizes `..` away, so a path that walks out of `.omp/agent` and back
    // in would otherwise pass a containment check on the result alone.
    checkPathTraversal({ relativePath: relativeDirPath, intendedRootDir: "." });
    checkPathTraversal({ relativePath, intendedRootDir: OMP_GLOBAL_DIR });
  } catch {
    throw new Error(`oh-my-pi global path must be within ${OMP_GLOBAL_DIR}: ${relativeDirPath}`);
  }
  // `.` rather than `""` for the agent directory itself: both join identically,
  // but only one of them compares equal to the declared shared-write path.
  return relativePath || ".";
}

/**
 * The directory a Pi-family layout writes to in the given scope. Only
 * oh-my-pi follows its agent-directory overrides; Pi and Gajae-Code keep their
 * static layout directories.
 */
export function getPiLayoutDir({ layout, global }: { layout: PiLayout; global: boolean }): string {
  if (!global) return layout.dir;
  return layout.toolTarget === "omp"
    ? getOmpRelativeDirPath({ global, relativeDirPath: layout.globalDir })
    : layout.globalDir;
}

/**
 * Both spellings the global `config.yml` can take: under `.omp/agent/`, or at
 * the root of a relocated agent directory. Declared unconditionally so the
 * derived shared-file keys — and the drift guards checked against them — do
 * not depend on the ambient environment.
 */
export function getOmpSharedConfigWritePaths(): SharedWritePath[] {
  return [
    { relativeDirPath: OMP_GLOBAL_DIR, relativeFilePath: OMP_CONFIG_FILE_NAME },
    { relativeDirPath: ".", relativeFilePath: OMP_CONFIG_FILE_NAME },
  ];
}

export function getOmpRulesyncOutputRoot({
  nativeOutputRoot,
  global,
}: {
  nativeOutputRoot: string;
  global: boolean;
}): string {
  return getToolRulesyncOutputRoot({ nativeOutputRoot, global, toolHome: getOmpAgentDir });
}
