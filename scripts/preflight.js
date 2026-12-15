'use strict';

/*
 * node scripts/preflight.js <KEY>
 * Spec: docs/designs/t2pr-start.md, "scripts/preflight.js".
 *
 * Exit 0: every check passed; a summary of the settings is on stdout.
 * Exit 2: every failure found is listed on stderr, followed by the checks that
 * could not run because an earlier one failed.
 * The Jira email and token are reported only as "set" or "missing".
 */

const fs = require('node:fs');

const {
  realDeps,
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  assertOriginMatches,
} = require('./lib/config');

const CREDENTIALS = ['T2PR_JIRA_EMAIL', 'T2PR_JIRA_TOKEN'];
const SETTINGS_FILE = '.claude/settings.local.json';

// One spelling for each folder: symlinks and, on Windows, short names,
// separators and letter case.
const canonical = (folder) => {
  const real = fs.realpathSync.native(folder);
  return process.platform === 'win32' ? real.toLowerCase() : real;
};

const oneLine = (text) =>
  String(text)
    .replace(/\/\/[^/@\s]+@/g, '//***@')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);

// A command with line breaks is quoted, so that each setting stays on one line.
const printable = (text) => (/[\r\n]/.test(text) ? JSON.stringify(text) : text);

function run(argv, deps) {
  const failures = [];
  const skipped = [];

  // Returns what fn returns, or undefined after recording why it failed.
  const attempt = (fn) => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof T2prError) failures.push(...error.failures.map((text) => (
        error.code === 'config-invalid' ? `.t2pr.json: ${text}` : text
      )));
      else failures.push(`unexpected error: ${oneLine(error.message)}`);
      return undefined;
    }
  };

  const command = (file, args, cwd = deps.cwd) => deps.exec(file, args, { cwd });
  const detail = (result) => oneLine(result.stderr) || `exit code ${result.code}`;

  const key = attempt(() => {
    if (argv.length !== 1) {
      throw new T2prError('invalid-key', `expected one issue key such as APP-12, got ${argv.length} arguments`);
    }
    return normalizeIssueKey(argv[0]);
  });

  const credentials = CREDENTIALS.map((name) => {
    const set = String(deps.env[name] || '').trim() !== '';
    if (!set) failures.push(`${name} is missing (set it under "env" in ${SETTINGS_FILE})`);
    return `${name}: ${set ? 'set' : 'missing'}`;
  });

  const hasGit = attempt(() => {
    const result = command('git', ['--version']);
    if (result.code === 127) throw new T2prError('git-failed', 'git is not installed or not on PATH');
    if (result.code !== 0) throw new T2prError('git-failed', `git does not run: ${detail(result)}`);
    return true;
  });

  let config;
  if (hasGit) {
    config = attempt(() => loadConfig(deps));

    // Ignore rules are relative to the repository root, not the current folder.
    const root = attempt(() => {
      const result = command('git', ['rev-parse', '--show-toplevel']);
      if (result.code !== 0) throw new T2prError('git-failed', `not in a git work tree: ${detail(result)}`);
      return result.stdout.replace(/\r?\n$/, '');
    });
    if (root === undefined) {
      skipped.push('ignored paths');
    } else {
      // From a subfolder, the worktree would be outside the working directory
      // and Claude Code would ask for permission to use it.
      attempt(() => {
        if (canonical(deps.cwd) !== canonical(root)) {
          throw new T2prError('not-root', `not at the repository root: start the session in ${root}`);
        }
      });
      const name = key || 'KEY';
      // git does not report a committed file as ignored, so that fails too.
      for (const [label, paths] of [
        ['.t2pr.json', ['.t2pr.json']],
        ['.t2pr/', [`.t2pr/runs/${name}.md`, `.t2pr/worktrees/${name}`]],
        [SETTINGS_FILE, [SETTINGS_FILE]],
      ]) {
        attempt(() => {
          for (const file of paths) {
            const result = command('git', ['check-ignore', '-q', '--', file], root);
            if (result.code === 1) {
              throw new T2prError(
                'not-ignored',
                `${label} is not ignored by git (add it to .gitignore; if it is committed, untrack it)`,
              );
            }
            if (result.code !== 0) {
              throw new T2prError('git-failed', `cannot check whether ${label} is ignored: ${detail(result)}`);
            }
          }
        });
      }
    }
  } else {
    skipped.push('.t2pr.json', 'ignored paths');
  }

  if (config) {
    attempt(() => assertOriginMatches(deps, config.gitRemote));
    if (key) attempt(() => assertKeyInProject(key, config.projectKey));
    else skipped.push('key prefix');

    if (config.gitHost === 'github') {
      attempt(() => {
        const result = command('gh', ['repo', 'view', '--json', 'nameWithOwner']);
        if (result.code === 127) throw new T2prError('gh-failed', 'gh is not installed or not on PATH');
        if (result.code !== 0) {
          throw new T2prError('gh-failed', `gh repo view cannot read the repository: ${detail(result)}`);
        }
      });
    }
  } else {
    // The host, remote and project key all come from .t2pr.json.
    skipped.push('origin address', 'key prefix', 'gh (GitHub only)');
  }

  let lines;
  if (failures.length === 0) {
    lines = [
      'preflight: ok',
      `key: ${key}`,
      `site: ${config.jiraSite}`,
      `projectKey: ${config.projectKey}`,
      `gitHost: ${config.gitHost}`,
      `defaultBranch: ${config.defaultBranch}`,
      `setupCommand: ${config.setupCommand === null ? '(none)' : printable(config.setupCommand)}`,
      `testCommand: ${printable(config.testCommand)}`,
      `titleTemplate: ${config.titleTemplate}`,
      ...credentials,
    ];
  } else {
    lines = [
      `preflight: failed (${failures.length})`,
      ...failures.map((text) => `- ${text}`),
      ...credentials,
      ...(skipped.length > 0 ? [`not checked: ${skipped.join(', ')}`] : []),
    ];
  }

  // A last guard: an argument or a program's message could repeat a credential.
  let text = `${lines.join('\n')}\n`;
  for (const name of CREDENTIALS) {
    const value = String(deps.env[name] || '').trim();
    if (value !== '') text = text.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '***');
  }

  if (failures.length === 0) {
    deps.stdout(text);
    return 0;
  }
  deps.stderr(text);
  return 2;
}

module.exports = { run };

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2), realDeps());
}
