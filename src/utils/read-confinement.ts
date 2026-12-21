import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * A scope in which a read through a symbolic link out of one directory is
 * refused before anything is read.
 *
 * `import` and `convert` at project scope copy what a tool's loader reads into
 * `.rulesync/` or into another tool's files, and a project checkout is somebody
 * else's tree: a committed `CLAUDE.md -> ~/.ssh/id_ed25519`, or a supporting
 * file a loader reads beside the one it was asked for, would carry content from
 * outside the project into files that are then committed. Judging the files a
 * loader returns is not enough, since a loader may read a second file (a
 * prompt beside an agent, a legacy fallback, a skill's supporting files) and
 * report only the first; so the file helpers consult this scope instead, and
 * a refused path reads as one that is not there.
 *
 * Only a path spelled inside `rootPath` is judged, and only once something is
 * there: a loader that deliberately reads elsewhere (the rulesync sources in
 * `exemptPaths`, which ownership checks consult) is left alone, and a path
 * that nothing answers for has nothing to read. A path that exists but has no
 * real path to judge (a link to `/dev/stdin` when that is a pipe) is refused.
 * A link that stays inside the root keeps working.
 *
 * The scope belongs to the asynchronous context `operation` runs in, not to
 * the call: work started inside it and left running after `operation` settles
 * keeps the confinement, and work started outside it never has it.
 *
 * This lives in its own module, importing nothing of rulesync's, so tests that
 * mock `file.js` wholesale still run their operation inside the scope.
 */
type ReadConfinement = {
  rootPath: string;
  realRootPath: string;
  exemptPaths: readonly string[];
  refusedPaths: Set<string>;
  onRefused: (params: { filePath: string; realPath: string | undefined; rootPath: string }) => void;
};

const readConfinements = new AsyncLocalStorage<ReadConfinement>();

function isInside({ rootPath, targetPath }: { rootPath: string; targetPath: string }): boolean {
  const relativePath = relative(rootPath, targetPath);
  return !(
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  );
}

/**
 * Run `operation` with reads confined to `rootPath`. `onRefused` is called
 * once for each path refused; the paths are also returned, resolved, so the
 * caller can tell which of the files a loader reported it was not allowed to
 * read.
 *
 * An exempt path that holds the root itself is ignored: exempting it would
 * exempt everything below the root, and so switch the confinement off for a
 * root placed inside, say, `.rulesync/`.
 */
export async function withReadConfinement<T>({
  rootPath,
  exemptPaths = [],
  onRefused,
  operation,
}: {
  rootPath: string;
  exemptPaths?: readonly string[];
  onRefused: ReadConfinement["onRefused"];
  operation: () => Promise<T>;
}): Promise<{ result: T; refusedPaths: ReadonlySet<string> }> {
  const resolvedRootPath = resolve(rootPath);
  let realRootPath: string;
  try {
    realRootPath = realpathSync.native(resolvedRootPath);
  } catch {
    // A root that cannot be resolved does not exist, so nothing inside it does
    // either and no read reaches the comparison.
    realRootPath = resolvedRootPath;
  }
  const confinement: ReadConfinement = {
    rootPath: resolvedRootPath,
    realRootPath,
    exemptPaths: exemptPaths
      .map((exemptPath) => resolve(exemptPath))
      .filter((exemptPath) => !isInside({ rootPath: exemptPath, targetPath: resolvedRootPath })),
    refusedPaths: new Set(),
    onRefused,
  };
  const result = await readConfinements.run(confinement, operation);
  return { result, refusedPaths: confinement.refusedPaths };
}

/** The scope `filePath` is judged by, or `undefined` when it is not judged at all. */
function judgingConfinement(absolutePath: string): ReadConfinement | undefined {
  const confinement = readConfinements.getStore();
  if (
    confinement === undefined ||
    !isInside({ rootPath: confinement.rootPath, targetPath: absolutePath }) ||
    confinement.exemptPaths.some((exemptPath) =>
      isInside({ rootPath: exemptPath, targetPath: absolutePath }),
    )
  ) {
    return undefined;
  }
  return confinement;
}

/**
 * The verdict once the real path is known: `realPath` is `undefined` for a
 * path that exists but cannot be resolved, which is refused as well.
 */
function refuses({
  confinement,
  absolutePath,
  realPath,
}: {
  confinement: ReadConfinement;
  absolutePath: string;
  realPath: string | undefined;
}): boolean {
  if (
    realPath !== undefined &&
    isInside({ rootPath: confinement.realRootPath, targetPath: realPath })
  ) {
    return false;
  }
  if (!confinement.refusedPaths.has(absolutePath)) {
    confinement.refusedPaths.add(absolutePath);
    confinement.onRefused({ filePath: absolutePath, realPath, rootPath: confinement.rootPath });
  }
  return true;
}

/**
 * Whether the scope this runs in refuses to read `filePath`: it is spelled
 * inside the confined root, outside every exempt path, exists, and resolves
 * outside the root or cannot be resolved at all. Always `false` outside a
 * scope.
 */
export async function isReadRefused(filePath: string): Promise<boolean> {
  const absolutePath = resolve(filePath);
  const confinement = judgingConfinement(absolutePath);
  if (confinement === undefined) {
    return false;
  }
  let realPath: string | undefined;
  try {
    realPath = await realpath(absolutePath);
  } catch {
    // Only a path `stat` cannot see either is missing (or a link that leads
    // nowhere): there is nothing to read, and the read reports that itself.
    if (
      !(await stat(absolutePath).then(
        () => true,
        () => false,
      ))
    ) {
      return false;
    }
  }
  return refuses({ confinement, absolutePath, realPath });
}

/**
 * {@link isReadRefused} for a caller that cannot wait, such as the directory
 * reader a glob walk calls.
 */
export function isReadRefusedSync(filePath: string): boolean {
  const absolutePath = resolve(filePath);
  const confinement = judgingConfinement(absolutePath);
  if (confinement === undefined) {
    return false;
  }
  let realPath: string | undefined;
  try {
    realPath = realpathSync.native(absolutePath);
  } catch {
    try {
      statSync(absolutePath);
    } catch {
      return false;
    }
  }
  return refuses({ confinement, absolutePath, realPath });
}

/** Whether reads are confined here at all, so a caller can skip the per-entry check otherwise. */
export function hasReadConfinement(): boolean {
  return readConfinements.getStore() !== undefined;
}
