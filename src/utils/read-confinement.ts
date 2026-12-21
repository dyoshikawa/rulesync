import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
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
 * Only a path spelled inside `rootPath` is judged, and only once it exists: a
 * loader that deliberately reads elsewhere (the rulesync sources in
 * `exemptPaths`, which ownership checks consult) is left alone, and a path
 * that does not exist has nothing to read. A link that stays inside the root
 * keeps working.
 *
 * This lives in its own module, importing nothing of rulesync's, so tests that
 * mock `file.js` wholesale still run their operation inside the scope.
 */
type ReadConfinement = {
  rootPath: string;
  realRootPath: Promise<string>;
  exemptPaths: readonly string[];
  refusedPaths: Set<string>;
  onRefused: (params: { filePath: string; realPath: string; rootPath: string }) => void;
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
  const confinement: ReadConfinement = {
    rootPath: resolvedRootPath,
    // A root that cannot be resolved does not exist, so nothing inside it does
    // either and no read reaches the comparison.
    realRootPath: realpath(resolvedRootPath).catch(() => resolvedRootPath),
    exemptPaths: exemptPaths.map((exemptPath) => resolve(exemptPath)),
    refusedPaths: new Set(),
    onRefused,
  };
  const result = await readConfinements.run(confinement, operation);
  return { result, refusedPaths: confinement.refusedPaths };
}

/**
 * Whether the scope this runs in refuses to read `filePath`: it is spelled
 * inside the confined root, outside every exempt path, exists, and resolves
 * outside the root. Always `false` outside a scope.
 */
export async function isReadRefused(filePath: string): Promise<boolean> {
  const confinement = readConfinements.getStore();
  if (confinement === undefined) {
    return false;
  }
  const absolutePath = resolve(filePath);
  if (
    !isInside({ rootPath: confinement.rootPath, targetPath: absolutePath }) ||
    confinement.exemptPaths.some((exemptPath) =>
      isInside({ rootPath: exemptPath, targetPath: absolutePath }),
    )
  ) {
    return false;
  }
  let realPath: string;
  try {
    realPath = await realpath(absolutePath);
  } catch {
    // Missing, or a link that leads nowhere: there is nothing to read, and the
    // read reports that itself.
    return false;
  }
  if (isInside({ rootPath: await confinement.realRootPath, targetPath: realPath })) {
    return false;
  }
  if (!confinement.refusedPaths.has(absolutePath)) {
    confinement.refusedPaths.add(absolutePath);
    confinement.onRefused({ filePath: absolutePath, realPath, rootPath: confinement.rootPath });
  }
  return true;
}

/** Whether reads are confined here at all, so a caller can skip the per-entry check otherwise. */
export function hasReadConfinement(): boolean {
  return readConfinements.getStore() !== undefined;
}
