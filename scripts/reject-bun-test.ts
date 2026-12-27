// Preloaded by `bun test` (`bunfig.toml`), which is Bun's own test runner and not
// the `test` script. It would find the test files, but they are written for Vitest
// on Node.js: under Bun some fail, and some write into the repository, because
// `path.resolve()` ignores a mocked `process.cwd()`.
process.stderr.write("The tests run on Vitest: use `bun run test`, not `bun test`.\n");
process.exit(1);
