import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  type Stats,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import module from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { constants, Script } from "node:vm";
import { crc32 } from "node:zlib";

// On Node.js most of the time of a command went into compiling the program, at
// every start anew. This keeps the compiled code between runs.
//
// Node.js has such a cache of its own (`module.enableCompileCache()`), used here
// for the dependencies. It keeps what is compiled when a file is loaded, though,
// and V8 compiles a function only when it is first called. So the program itself
// goes through `node:vm`, whose cache can be taken when the command is done and
// then holds every function that ran, and is extended when later runs need more.

/** The checksums of the source and of the compiled code, in front of the latter. */
const HEADER_BYTES = 8;

/**
 * How long the compiled code is used before a run checks, at its end, whether it
 * has compiled functions the cache does not have. The check takes a while, and
 * the first command after an installation is rarely the largest.
 */
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
/** How much larger the compiled code has to be to be worth writing again. */
const REFRESH_GROWTH = 1.05;

/**
 * Where the compiled code is kept: in the package's own `node_modules/`, never
 * in a shared temporary directory. Compiled code is run as it is found, so only
 * the owner may write there, whatever the umask. It also goes away with the
 * package. `undefined` where nothing is to be cached.
 */
function findCacheDir(entryPath: string): string | undefined {
  // Not for the sources, nor for a compiled binary, which has nothing to compile.
  // The variable is the one that turns off the cache of Node.js.
  if (
    !entryPath.endsWith(".js") ||
    process.versions.bun ||
    process.env.NODE_DISABLE_COMPILE_CACHE
  ) {
    return undefined;
  }
  const packageDir = dirname(dirname(dirname(entryPath)));
  // Under `sudo`, files of root's would be left in the package of a user.
  const uid = process.getuid?.();
  if (uid !== undefined && statSync(packageDir).uid !== uid) {
    return undefined;
  }
  const cacheDir = join(
    packageDir,
    "node_modules",
    ".cache",
    "rulesync",
    `${process.version}-${process.platform}-${process.arch}`,
  );
  const stats = lstatSync(cacheDir, { throwIfNoEntry: false });
  if (stats === undefined) {
    if (process.env.CI) {
      return undefined;
    }
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    return cacheDir;
  }
  return isPrivateDirectory(stats, uid) ? cacheDir : undefined;
}

/** Whether nobody but `uid` can have put files there. Windows has no such answer. */
function isPrivateDirectory(stats: Stats, uid: number | undefined): boolean {
  if (!stats.isDirectory()) {
    return false;
  }
  return uid === undefined || (stats.uid === uid && (stats.mode & 0o022) === 0);
}

/** The compiled code at `cachePath`, if it is whole and was made from this very source. */
function readCompiledCode({
  cachePath,
  sourceChecksum,
}: {
  cachePath: string;
  sourceChecksum: number;
}): Buffer | undefined {
  let content: Buffer;
  try {
    content = readFileSync(cachePath);
  } catch {
    return undefined;
  }
  // V8 compares the version it was made by, but only the length of the source.
  if (content.length <= HEADER_BYTES || content.readUInt32LE(0) !== sourceChecksum) {
    return undefined;
  }
  const code = content.subarray(HEADER_BYTES);
  return content.readUInt32LE(4) === crc32(code) ? code : undefined;
}

function writeCompiledCode({
  cachePath,
  sourceChecksum,
  code,
}: {
  cachePath: string;
  sourceChecksum: number;
  code: Buffer;
}): void {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(sourceChecksum, 0);
  header.writeUInt32LE(crc32(code), 4);
  // Another run may be reading or writing the same file.
  const temporaryPath = `${cachePath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, Buffer.concat([header, code]), { mode: 0o600, flag: "wx" });
  renameSync(temporaryPath, cachePath);
}

type LoadedScript = {
  script: Script;
  cachePath: string;
  sourceChecksum: number;
  /** The size of the compiled code it was loaded with, 0 for none. */
  cachedBytes: number;
};

/** Write the compiled code the cache lacks and, once in a while, what it has too little of. */
function updateCache({ cacheDir, scripts }: { cacheDir: string; scripts: LoadedScript[] }): void {
  // The directory is as old as the last file written to it, or the last check.
  const isRefreshing = Date.now() - statSync(cacheDir).mtimeMs > REFRESH_INTERVAL_MS;
  for (const { script, cachePath, sourceChecksum, cachedBytes } of scripts) {
    if (cachedBytes > 0 && !isRefreshing) {
      continue;
    }
    const code = script.createCachedData();
    if (code.length > cachedBytes * REFRESH_GROWTH) {
      writeCompiledCode({ cachePath, sourceChecksum, code });
    }
  }
  if (isRefreshing) {
    const now = new Date();
    utimesSync(cacheDir, now, now);
  }
}

/**
 * Load the CommonJS file at `filePath` like `require()`, with it and the files it
 * requires by a relative path compiled from `cacheDir` where that has them.
 * They are added to `scripts`.
 */
function requireWithCache({
  filePath,
  cacheDir,
  scripts,
}: {
  filePath: string;
  cacheDir: string;
  scripts: LoadedScript[];
}): unknown {
  const modules = new Map<string, { exports: unknown }>();
  const load = (path: string): unknown => {
    const loaded = modules.get(path);
    if (loaded !== undefined) {
      return loaded.exports;
    }
    const source = readFileSync(path);
    const sourceChecksum = crc32(source);
    const cachePath = join(cacheDir, `${basename(path)}.bin`);
    const cachedData = readCompiledCode({ cachePath, sourceChecksum });
    const script = new Script(module.wrap(source.toString("utf-8")), {
      filename: path,
      ...(cachedData === undefined ? {} : { cachedData }),
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    const isCached = cachedData !== undefined && script.cachedDataRejected !== true;
    scripts.push({
      script,
      cachePath,
      sourceChecksum,
      cachedBytes: isCached ? cachedData.length : 0,
    });
    const requireExternal = module.createRequire(path);
    const requireFrom = (id: string): unknown =>
      id.startsWith(".") ? load(resolve(dirname(path), id)) : requireExternal(id);
    const loading = { exports: {} as unknown };
    modules.set(path, loading);
    script.runInThisContext()(loading.exports, requireFrom, loading, path, dirname(path));
    return loading.exports;
  };
  return load(filePath);
}

/**
 * The exports of `program.cjs` beside the built entry `entryPath`
 * (`dist/cli/index.js`), loaded with the compiled code of an earlier run and
 * leaving behind that of this one. `undefined` when it cannot be done here: the
 * caller then imports the module as usual.
 */
export function loadProgramWithCodeCache({
  entryPath,
}: {
  entryPath: string | undefined;
}): typeof import("./program.js") | undefined {
  try {
    const cacheDir = entryPath === undefined ? undefined : findCacheDir(entryPath);
    if (entryPath === undefined || cacheDir === undefined) {
      return undefined;
    }
    // A CI job usually installs the package, runs it once and throws it away.
    const isWriting = !process.env.CI;
    if (isWriting) {
      module.enableCompileCache(cacheDir);
    }
    const scripts: LoadedScript[] = [];
    const program = requireWithCache({
      filePath: join(dirname(entryPath), "program.cjs"),
      cacheDir,
      scripts,
    }) as typeof import("./program.js");
    if (isWriting) {
      process.once("exit", () => {
        try {
          updateCache({ cacheDir, scripts });
        } catch {
          // Not writable, or no space left: the next run compiles again.
        }
      });
    }
    return program;
  } catch {
    return undefined;
  }
}
