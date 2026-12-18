'use strict';

/*
 * Says which planned files are protected and how many count toward the size
 * limit, before any code is written. publish.js makes the final check on
 * protected files. Specs: docs/designs/t2pr-start-features.md and
 * docs/designs/t2pr-start-interactive.md, "Counting files".
 *
 *   node scripts/check-paths.js <path> [<path> ...] [--new-tests <path> ...]
 *
 * Paths are relative to the repository root. Include files to be deleted. The
 * paths after --new-tests are new test files: they are checked for protected
 * paths but not counted.
 *
 * stdout: exits 0 and 10 { "protected": [...], "translations": [...],
 *         "counted": <number> }. translations are the files left out of the
 *         count as translations. stderr: one line on failure.
 * Exit codes: 0 no path is protected, 10 at least one is, 2 no planned path was
 * given, a path is absolute or contains a ".." part, the settings are invalid or
 * a git command failed.
 */

const { realDeps, T2prError, loadConfig, findProtectedPaths, countFiles, oneLine } = require('./lib/config');

const USAGE = 'usage: check-paths.js <path> [<path> ...] [--new-tests <path> ...]';

function argumentProblem(files, all) {
  if (files.length === 0) return USAGE;
  for (const each of all) {
    const shown = JSON.stringify(each);
    if (each.trim() === '') return 'a path is empty';
    // The same on every system: a Windows path is not relative on Linux either.
    if (/^([\\/]|[A-Za-z]:)/.test(each)) return `${shown} is absolute: give paths relative to the repository root`;
    if (each.split(/[\\/]/).includes('..')) return `${shown} contains "..": give paths relative to the repository root`;
  }
  return null;
}

function run(argv, deps) {
  const fail = (reason) => {
    deps.stderr(`${oneLine(reason)}\n`);
    return 2;
  };
  const split = argv.indexOf('--new-tests');
  const files = split === -1 ? argv : argv.slice(0, split);
  const newTestFiles = split === -1 ? [] : argv.slice(split + 1);
  if (newTestFiles.includes('--new-tests')) return fail(USAGE);
  const problem = argumentProblem(files, [...files, ...newTestFiles]);
  if (problem) return fail(problem);
  try {
    const { extraProtectedPaths, translationPaths } = loadConfig(deps, { fetch: false });
    const found = findProtectedPaths([...files, ...newTestFiles], extraProtectedPaths);
    const { countedFiles, translations } = countFiles({ files, newTestFiles }, translationPaths);
    deps.stdout(`${JSON.stringify({ protected: found, translations, counted: countedFiles.length })}\n`);
    return found.length > 0 ? 10 : 0;
  } catch (error) {
    return fail(error instanceof T2prError ? error.message : `unexpected error: ${error && error.message}`);
  }
}

module.exports = { run };

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2), realDeps());
}
