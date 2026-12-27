---
root: false
targets: ["*"]
description: "When you write any code, must follow these guidelines."
globs: ["**/*.ts"]
---

# Coding Guidelines

- If the arguments are multiple, you should use object as the argument.
  - Not only function arguments, but also class constructor those.
- If you have to write validation logics, please consider using Valibot to do it actively.
  - Import it as `import * as v from "../utils/valibot.js"` (`src/utils/valibot.ts`), never from `"valibot"`: our module replaces the parts of Valibot that accept arrays as objects, drop keys such as `constructor`, or quote the input value, which can be a secret, in error messages.
- Do not add a runtime dependency; write the code yourself. See the "Dependency Policy" in `CONTRIBUTING.md`.
- To import codes, you should always use static imports. You should not use dynamic imports.
  - Because static imports are easier to analyze and optimize by bundlers such as tree-shaking.
  - The exception is what only one CLI command needs: `src/cli/program.ts` imports each command when it runs, so that the others do not wait for it to load.
- TypeScript file names should be in kebab-case, even for class implementation files.
- Don't create ballel files. Please always direct import the implementation file.
  - The maintainer thinks that ballel files are harmful to tree-shaking and import path transparency.
- The default value of `outputRoot` should be `process.cwd()` because it is easier to mock in tests compared to hardcoding `"."`. However, the default value of `relativeDirPath` should be `"."` because it should be relative path to concatenate with `outputRoot`.
- When logging errors, you must use `formatError` function in `src/utils/error.ts` to format the error message.
- When writing any filesystem path, you must always use `join` function in `node:path` to join the path because it must support both Windows and Unix-like paths.
- When writing non-filesystem paths (e.g., API paths, gitignore entries, generated file content), use `path.posix.join` or `toPosixPath` from `src/utils/file.ts` to ensure forward slashes regardless of platform.
- When writing Rulesync file paths, you must consider using constants in `src/constants/rulesync-paths.ts` to avoid hardcoding paths.
- You should always use `v.looseObject()` for schemas representing frontmatter keys. This is because various AI tools update very quickly and parameters are constantly being added.
