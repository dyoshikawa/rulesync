import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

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
 * real path to judge (a link to `/dev/stdin` when that is a pipe, or a path
 * too long for the native `realpath`) is refused. On Windows only, where the
 * native `realpath` fails on some volumes for any other reason than a missing
 * path (RAM disks, some virtual or cloud drives, a volume mounted in a
 * folder), a bounded walk with `lstat` and `readlink` decides instead, and its
 * answer counts only when it names the very file the OS opens.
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
  roots: readonly ConfinedRoot[];
  exemptPaths: readonly string[];
  refusedPaths: Set<string>;
  onRefused: (params: { filePath: string; realPath: string | undefined; rootPath: string }) => void;
  /** Only report what would be refused, and let it be read. */
  observeOnly: boolean;
};

type ConfinedRoot = {
  rootPath: string;
  realRootPath: string;
  /** What is read below the root: what resolves inside it, what no link leads to, or nothing. */
  allows: "inside" | "unlinked" | "nothing";
};

const readConfinements = new AsyncLocalStorage<ReadConfinement>();

/** How many symbolic links the fallback walk follows before it gives up, as the OS does. */
const MAX_WALK_LINK_HOPS = 40;

/** Whether a failed `realpath` only says the path, or a part of it, is not there. */
function isMissingPathError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Whether a path the native `realpath` cannot resolve is walked by hand. Only
 * on Windows, for the volumes it fails on. Elsewhere such a path is refused:
 * Node's own `realpath` (before Node 26) resolves a `..` in a link's target
 * by its spelling rather than by the links in it, and a path too long for the
 * native call is something a repository can commit.
 */
function walksWhereNativeRealpathFails(): boolean {
  return process.platform === "win32";
}

/**
 * Resolve `absolutePath` one component at a time with `lstat` and
 * `readlink`, or `undefined` when a component is missing or more than
 * {@link MAX_WALK_LINK_HOPS} links are crossed. The part already resolved has
 * no link in it, so a `..` (in the path or in a link's target) leaves it for
 * its real parent rather than undoing a component by its spelling.
 */
function walkRealPathSync(absolutePath: string): string | undefined {
  const separators = sep === "\\" ? /[\\/]+/ : /\/+/;
  const componentsOf = (path: string): string[] =>
    path
      .slice(parse(path).root.length)
      .split(separators)
      .filter((component) => component !== "" && component !== ".");
  let resolved = parse(absolutePath).root;
  const pending = componentsOf(absolutePath);
  let hops = 0;
  for (let component = pending.shift(); component !== undefined; component = pending.shift()) {
    if (component === "..") {
      resolved = dirname(resolved);
      continue;
    }
    const candidate = join(resolved, component);
    try {
      if (!lstatSync(candidate).isSymbolicLink()) {
        resolved = candidate;
        continue;
      }
      hops += 1;
      if (hops > MAX_WALK_LINK_HOPS) {
        return undefined;
      }
      const target = readlinkSync(candidate);
      if (isAbsolute(target)) {
        resolved = parse(target).root;
      }
      pending.unshift(...componentsOf(target));
    } catch {
      return undefined;
    }
  }
  return resolved;
}

/**
 * {@link walkRealPathSync}, kept only when it names the file the OS opens for
 * `absolutePath`: the same device and inode, and an inode the volume reports.
 */
function walkedRealPathSync(absolutePath: string): string | undefined {
  const walked = walkRealPathSync(absolutePath);
  if (walked === undefined) {
    return undefined;
  }
  try {
    const opened = statSync(absolutePath, { bigint: true });
    const named = statSync(walked, { bigint: true });
    if (opened.ino === 0n || opened.dev !== named.dev || opened.ino !== named.ino) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return walked;
}

/**
 * The real path of `absolutePath`, or `undefined` when it has none to judge:
 * the native `realpath`, and on Windows a checked walk when that fails for
 * another reason than a missing path.
 */
async function realPathOf(absolutePath: string): Promise<string | undefined> {
  try {
    return await realpath(absolutePath);
  } catch (error) {
    if (isMissingPathError(error) || !walksWhereNativeRealpathFails()) {
      return undefined;
    }
  }
  // Rare enough (one volume type, on one platform) to be done synchronously.
  return walkedRealPathSync(absolutePath);
}

/** {@link realPathOf}, synchronously. */
function realPathOfSync(absolutePath: string): string | undefined {
  try {
    return realpathSync.native(absolutePath);
  } catch (error) {
    if (isMissingPathError(error) || !walksWhereNativeRealpathFails()) {
      return undefined;
    }
  }
  return walkedRealPathSync(absolutePath);
}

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
  const root = confineRoot({ rootPath, allows: "inside" });
  const resolvedRootPath = root.rootPath;
  const confinement: ReadConfinement = {
    roots: [root],
    exemptPaths: exemptPaths
      .map((exemptPath) => resolve(exemptPath))
      .filter((exemptPath) => !isInside({ rootPath: exemptPath, targetPath: resolvedRootPath })),
    refusedPaths: new Set(),
    onRefused,
    observeOnly: false,
  };
  const result = await readConfinements.run(confinement, operation);
  return { result, refusedPaths: confinement.refusedPaths };
}

function confineRoot({
  rootPath,
  allows,
}: Pick<ConfinedRoot, "rootPath" | "allows">): ConfinedRoot {
  const resolvedRootPath = resolve(rootPath);
  return {
    rootPath: resolvedRootPath,
    // A root without a real path is compared by its spelling, which can only
    // refuse more: a real path has no link in it, so it lies under that
    // spelling only when the spelling has no link either, and is the root.
    realRootPath: realPathOfSync(resolvedRootPath) ?? resolvedRootPath,
    allows,
  };
}

/** A read below one of the `rootPaths` that a symbolic link, or the root itself, rules out. */
export type LinkedRead = { filePath: string; rootPath: string; reason: "link" | "root" };

/**
 * Run `operation` with every read below `rootPaths` refused that a symbolic
 * link below its root leads to, wherever that link leads, and every read below
 * a root for which `isRootAllowed` answers `false` for its real path. A path
 * below several roots is judged by the innermost one. With `observeOnly` the
 * reads go through, and are only reported.
 */
export async function withLinkedReadsRefused<T>({
  rootPaths,
  isRootAllowed,
  observeOnly = false,
  operation,
}: {
  rootPaths: readonly string[];
  isRootAllowed: (realRootPath: string) => boolean;
  observeOnly?: boolean;
  operation: () => Promise<T>;
}): Promise<{ result: T; linkedReads: readonly LinkedRead[] }> {
  const roots = [...new Set(rootPaths.map((rootPath) => resolve(rootPath)))]
    .toSorted((a, b) => b.length - a.length)
    .map((rootPath): ConfinedRoot => {
      const root = confineRoot({ rootPath, allows: "unlinked" });
      return isRootAllowed(root.realRootPath) ? root : { ...root, allows: "nothing" };
    });
  const refusingRoots = new Set(
    roots.filter(({ allows }) => allows === "nothing").map(({ rootPath }) => rootPath),
  );
  const linkedReads: LinkedRead[] = [];
  const confinement: ReadConfinement = {
    roots,
    exemptPaths: [],
    refusedPaths: new Set(),
    onRefused: ({ filePath, rootPath }) => {
      const reason = refusingRoots.has(rootPath) ? "root" : "link";
      linkedReads.push({ filePath, rootPath, reason });
    },
    observeOnly,
  };
  const result = await readConfinements.run(confinement, operation);
  return { result, linkedReads };
}

/** The scope and root `filePath` is judged by, or `undefined` when it is not judged at all. */
function judgingConfinement(
  absolutePath: string,
): { confinement: ReadConfinement; root: ConfinedRoot } | undefined {
  const confinement = readConfinements.getStore();
  const root = confinement?.roots.find(({ rootPath }) =>
    isInside({ rootPath, targetPath: absolutePath }),
  );
  if (
    confinement === undefined ||
    root === undefined ||
    confinement.exemptPaths.some((exemptPath) =>
      isInside({ rootPath: exemptPath, targetPath: absolutePath }),
    )
  ) {
    return undefined;
  }
  return { confinement, root };
}

/** Whether `root` lets a path be read that resolves to `realPath`. */
function rootAllows({
  root,
  absolutePath,
  realPath,
}: {
  root: ConfinedRoot;
  absolutePath: string;
  realPath: string;
}): boolean {
  switch (root.allows) {
    case "inside":
      return isInside({ rootPath: root.realRootPath, targetPath: realPath });
    case "unlinked":
      return realPath === join(root.realRootPath, relative(root.rootPath, absolutePath));
    case "nothing":
      return false;
  }
}

/**
 * The verdict once the real path is known: `realPath` is `undefined` for a
 * path that exists but cannot be resolved, which is refused as well.
 */
function refuses({
  confinement,
  root,
  absolutePath,
  realPath,
}: {
  confinement: ReadConfinement;
  root: ConfinedRoot;
  absolutePath: string;
  realPath: string | undefined;
}): boolean {
  if (realPath !== undefined && rootAllows({ root, absolutePath, realPath })) {
    return false;
  }
  if (!confinement.refusedPaths.has(absolutePath)) {
    confinement.refusedPaths.add(absolutePath);
    confinement.onRefused({ filePath: absolutePath, realPath, rootPath: root.rootPath });
  }
  return !confinement.observeOnly;
}

/**
 * Whether the scope this runs in refuses to read `filePath`: it is spelled
 * inside the confined root, outside every exempt path, exists, and resolves
 * outside the root or cannot be resolved at all (for
 * {@link withLinkedReadsRefused}, see there). Always `false` outside a scope.
 */
export async function isReadRefused(filePath: string): Promise<boolean> {
  const absolutePath = resolve(filePath);
  const judging = judgingConfinement(absolutePath);
  if (judging === undefined) {
    return false;
  }
  const realPath = await realPathOf(absolutePath);
  // Only a path `stat` cannot see either is missing (or a link that leads
  // nowhere): there is nothing to read, and the read reports that itself.
  if (
    realPath === undefined &&
    !(await stat(absolutePath).then(
      () => true,
      () => false,
    ))
  ) {
    return false;
  }
  return refuses({ ...judging, absolutePath, realPath });
}

/**
 * {@link isReadRefused} for a caller that cannot wait, such as the directory
 * reader a glob walk calls.
 */
export function isReadRefusedSync(filePath: string): boolean {
  const absolutePath = resolve(filePath);
  const judging = judgingConfinement(absolutePath);
  if (judging === undefined) {
    return false;
  }
  const realPath = realPathOfSync(absolutePath);
  if (realPath === undefined) {
    try {
      statSync(absolutePath);
    } catch {
      return false;
    }
  }
  return refuses({ ...judging, absolutePath, realPath });
}

/** Whether reads are confined here at all, so a caller can skip the per-entry check otherwise. */
export function hasReadConfinement(): boolean {
  return readConfinements.getStore() !== undefined;
}
