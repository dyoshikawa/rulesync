import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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
// then holds every function that ran.

/** The checksums of the source and of the compiled code, in front of the latter. */
const HEADER_BYTES = 8;

/**
 * Where the compiled code is kept: in the package's own `node_modules/`, never
 * in a shared temporary directory. Compiled code is run as it is found, and
 * whoever can write here can change the program itself anyway. It also goes away
 * with the package. `undefined` where nothing is to be cached.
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
  return join(
    packageDir,
    "node_modules",
    ".cache",
    "rulesync",
    `${process.version}-${process.arch}`,
  );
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
  mkdirSync(dirname(cachePath), { recursive: true });
  // Another run may be reading or writing the same file.
  const temporaryPath = `${cachePath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, Buffer.concat([header, code]));
  renameSync(temporaryPath, cachePath);
}

type UncachedScript = { script: Script; cachePath: string; sourceChecksum: number };

/**
 * Load the CommonJS file at `filePath` like `require()`, with it and the files it
 * requires by a relative path compiled from `cacheDir` where that has them.
 * Those it does not have are added to `uncached`.
 */
function requireWithCache({
  filePath,
  cacheDir,
  uncached,
}: {
  filePath: string;
  cacheDir: string;
  uncached: UncachedScript[];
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
    if (cachedData === undefined || script.cachedDataRejected === true) {
      uncached.push({ script, cachePath, sourceChecksum });
    }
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
    module.enableCompileCache(cacheDir);
    const uncached: UncachedScript[] = [];
    const program = requireWithCache({
      filePath: join(dirname(entryPath), "program.cjs"),
      cacheDir,
      uncached,
    }) as typeof import("./program.js");
    // A CI job usually installs the package, runs it once and throws it away.
    if (!process.env.CI) {
      process.once("exit", () => {
        try {
          for (const { script, ...rest } of uncached) {
            writeCompiledCode({ ...rest, code: script.createCachedData() });
          }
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
