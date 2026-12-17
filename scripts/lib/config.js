'use strict';

/*
 * Shared settings code for the t2pr scripts. Spec: docs/designs/t2pr-start.md.
 *
 * Exports
 *
 *   realDeps() -> { cwd, env, stdout(str), stderr(str), exec, request, readStdin }
 *     The real dependencies passed to a script's run(argv, deps).
 *     stdout/stderr write the string as given (no newline is added).
 *     exec(file, args, { cwd }) -> { code, stdout, stderr }
 *       Synchronous, no shell. code is 127 when the program is missing. It does
 *       not throw for a failing program.
 *     request(url, { headers, timeoutMs }) -> Promise<{ status, headers, body }>
 *       HTTPS GET. body is a string. Redirects are returned, not followed.
 *       Rejects on network errors and on timeout (error.code 'ETIMEDOUT').
 *     readStdin() -> string
 *       Synchronous read of standard input as UTF-8, without a leading BOM.
 *
 *   stripBom(text) -> text without a leading BOM
 *
 *   PLACEHOLDER_TOKEN
 *     The value /t2pr:setup writes where the Jira token goes. Every script
 *     rejects it before any request to Jira.
 *
 *   CONFIG_FILE, SETTINGS_FILE, IGNORE_ENTRIES
 *     '.t2pr.json', '.claude/settings.local.json', and the three .gitignore
 *     entries that keep local files out of git.
 *
 *   FIELDS
 *     Field name -> [required, test, what it must be] for .t2pr.json.
 *
 *   redact(text), oneLine(text)
 *     Remove credentials written into a remote address; oneLine also collapses
 *     white space and cuts to 500 characters.
 *
 *   mainCheckout(deps) -> folder
 *     The main worktree, as git lists it first.
 *
 *   canonical(folder) -> folder
 *     One spelling for a folder (symlinks, Windows short names, separators and
 *     letter case resolved), for comparing two paths.
 *
 *   T2prError(code, reason, failures?)
 *     The error thrown by every function below. message === reason, one line.
 *     failures is a list of strings (every problem found), [reason] by default.
 *     code is one of:
 *       'invalid-key'     the argument is not one issue key
 *       'key-mismatch'    the key belongs to another project
 *       'config-missing'  there is no .t2pr.json in the main checkout
 *       'config-invalid'  .t2pr.json is not valid JSON or a field is wrong
 *       'git-failed'      git is missing or a git command failed
 *       'remote-mismatch' origin's fetch or push address is not gitRemote
 *
 *   normalizeIssueKey(input) -> 'APP-12'
 *     Trims and uppercases. Throws 'invalid-key'.
 *
 *   assertKeyInProject(key, projectKey) -> void
 *     key is a normalized key. Throws 'key-mismatch'.
 *
 *   loadConfig(deps, { fetch = true }) -> config
 *     Fetches origin (unless fetch is false), then reads and validates the local .t2pr.json in the main
 *     checkout, also when deps.cwd is a linked worktree. The file is ignored by
 *     git, so a worktree has no copy. Uses deps.exec and deps.cwd.
 *     Throws 'git-failed', 'config-missing' or 'config-invalid'. It does not
 *     compare origin with gitRemote: call assertOriginMatches for that.
 *
 *   validateConfig(value) -> config
 *     value is the parsed JSON. Returns a new object with every field present:
 *     setupCommand and stepsField are null when absent, bugTypes defaults to
 *     ['Bug'], extraProtectedPaths to [], titleTemplate to
 *     'fix: {summary} [{key}]', prBody to 'empty'. Throws 'config-invalid' with one
 *     entry in failures for each bad or unknown field.
 *
 *   isBugType(typeName, config) -> boolean
 *     True when typeName is in config.bugTypes, ignoring letter case.
 *
 *   assertOriginMatches(deps, gitRemote) -> void
 *     Both the fetch and the push address of origin must be exactly gitRemote,
 *     with only one of each. Throws 'remote-mismatch' or 'git-failed'.
 *
 *   PROTECTED_PATHS -> frozen array of patterns
 *
 *   isProtectedPath(path, extraProtectedPaths = []) -> boolean
 *     path is relative to the repository root, unquoted (use git's -z output).
 *
 *   findProtectedPaths(paths, extraProtectedPaths = []) -> array
 *     The protected members of paths, unchanged and in order.
 */

const childProcess = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

const CONFIG_FILE = '.t2pr.json';
const SETTINGS_FILE = '.claude/settings.local.json';
const IGNORE_ENTRIES = Object.freeze(['.t2pr.json', '.t2pr/', SETTINGS_FILE]);
// Plainly fake, and compared by exact match, so no real token equals it.
const PLACEHOLDER_TOKEN = 'REPLACE_WITH_YOUR_JIRA_API_TOKEN';
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

class T2prError extends Error {
  constructor(code, reason, failures) {
    super(reason);
    this.name = 'T2prError';
    this.code = code;
    this.reason = reason;
    this.failures = failures || [reason];
  }
}

// ---------------------------------------------------------------- real deps

// On Windows, a bare program name is otherwise looked up in the working
// directory first, so a git.exe or gh.exe planted in a repository would run.
function resolveProgram(file, env) {
  if (process.platform !== 'win32' || /[\\/]/.test(file)) return file;
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
  const names = /\.(exe|com)$/i.test(file) ? [file] : [`${file}.com`, `${file}.exe`];
  for (const entry of String(env[pathName] || '').split(';')) {
    const dir = entry.replace(/"/g, '');
    if (!path.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Not in this folder.
      }
    }
  }
  return null;
}

function exec(file, args, options = {}) {
  const cwd = options.cwd || process.cwd();
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };
  const missing = { code: 127, stdout: '', stderr: `${file}: program not found` };
  const program = resolveProgram(file, env);
  if (program === null) return missing;
  const result = childProcess.spawnSync(program, args, {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  if (result.error) {
    // A missing working directory also reports ENOENT.
    if (result.error.code === 'ENOENT' && fs.existsSync(cwd)) return missing;
    return { code: 1, stdout: result.stdout || '', stderr: `${file}: ${result.error.message}` };
  }
  return {
    code: result.status === null ? 1 : result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function request(url, options = {}) {
  const { headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  return new Promise((resolve, reject) => {
    let timer;
    const fail = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    const req = https.request(url, { method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('the response was cut off')));
      res.on('end', () => {
        clearTimeout(timer);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', fail);
    // A limit on the whole request, not only on a silent socket.
    timer = setTimeout(() => {
      const error = new Error(`the request timed out after ${timeoutMs} ms`);
      error.code = 'ETIMEDOUT';
      fail(error);
      req.destroy();
    }, timeoutMs);
    req.end();
  });
}

const stripBom = (text) => text.replace(/^\uFEFF/, '');

function readStdin() {
  try {
    return stripBom(fs.readFileSync(0, 'utf8'));
  } catch {
    return '';
  }
}

// One spelling for each folder: symlinks and, on Windows, short names,
// separators and letter case.
function canonical(folder) {
  const real = fs.realpathSync.native(folder);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function realDeps() {
  return {
    cwd: process.cwd(),
    env: process.env,
    stdout: (str) => {
      process.stdout.write(str);
    },
    stderr: (str) => {
      process.stderr.write(str);
    },
    exec,
    request,
    readStdin,
  };
}

// ---------------------------------------------------------------- issue keys

function normalizeIssueKey(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  // Checked before uppercasing: some non-ASCII letters uppercase to ASCII.
  if (!/^[A-Za-z][A-Za-z0-9_]*-[0-9]+$/.test(text)) {
    throw new T2prError(
      'invalid-key',
      `not an issue key: ${JSON.stringify(input === undefined ? '' : input)} (expected one key such as APP-12)`,
    );
  }
  return text.toUpperCase();
}

function assertKeyInProject(key, projectKey) {
  if (key.slice(0, key.lastIndexOf('-')) !== projectKey) {
    throw new T2prError('key-mismatch', `${key} does not belong to project ${projectKey}`);
  }
}

// ---------------------------------------------------------------- validation

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isTextList = (value) => Array.isArray(value) && value.every(isText);

function isBranchName(value) {
  return (
    isText(value) &&
    value !== '@' &&
    value !== 'HEAD' &&
    // eslint-disable-next-line no-control-regex
    !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^[-/]|[/.]$/.test(value) &&
    value.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'))
  );
}

const DEFAULT_TITLE_TEMPLATE = 'fix: {summary} [{key}]';

// The text outside {summary} and {key} must be safe inside the double quotes
// the skill puts around the title in `git commit -m` and `--title`.
function isTitleTemplate(value) {
  if (typeof value !== 'string' || value.startsWith('-')) return false;
  if (!value.includes('{summary}') || !value.includes('{key}')) return false;
  const literal = value.split('{summary}').join('').split('{key}').join('');
  return /^[A-Za-z0-9 .,:_()[\]-]*$/.test(literal);
}

// name: [required, test, what it must be]
const FIELDS = {
  jiraSite: [
    true,
    (v) => typeof v === 'string' && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.atlassian\.net$/i.test(v),
    'a host name such as name.atlassian.net',
  ],
  projectKey: [
    true,
    (v) => typeof v === 'string' && /^[A-Z][A-Z0-9_]*$/.test(v),
    'an upper-case Jira project key such as APP',
  ],
  gitRemote: [
    true,
    // eslint-disable-next-line no-control-regex
    (v) => isText(v) && v === v.trim() && !/[\x00-\x1f]/.test(v),
    "the address of origin, with no surrounding spaces",
  ],
  gitHost: [true, (v) => v === 'github' || v === 'gitlab', '"github" or "gitlab"'],
  defaultBranch: [true, isBranchName, 'a branch name'],
  testCommand: [true, isText, 'a non-empty string'],
  setupCommand: [false, isText, 'a non-empty string'],
  bugTypes: [false, (v) => isTextList(v) && v.length > 0, 'a non-empty list of type names'],
  stepsField: [
    false,
    (v) => typeof v === 'string' && /^customfield_[0-9]+$/.test(v),
    'a custom field id such as customfield_10042',
  ],
  extraProtectedPaths: [false, isTextList, 'a list of path patterns'],
  titleTemplate: [
    false,
    isTitleTemplate,
    'one line with {summary} and {key}, no other braces, only letters, digits, spaces and . , : - _ ( ) [ ], not starting with "-"',
  ],
  prBody: [false, (v) => v === 'empty' || v === 'full', '"empty" or "full"'],
};

function invalidConfig(failures) {
  return new T2prError('config-invalid', `${CONFIG_FILE} is invalid: ${failures.join('; ')}`, failures);
}

function validateConfig(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidConfig(['the file must hold one JSON object']);
  }
  const has = (name) => Object.prototype.hasOwnProperty.call(value, name);
  const failures = [];
  for (const [name, [required, test, expected]] of Object.entries(FIELDS)) {
    if (!has(name)) {
      if (required) failures.push(`${name} is missing`);
    } else if (!test(value[name])) {
      failures.push(`${name} must be ${expected}`);
    }
  }
  // A misspelled optional field would otherwise be dropped without a word.
  for (const name of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(FIELDS, name)) {
      failures.push(`unknown field ${JSON.stringify(name)}`);
    }
  }
  if (failures.length > 0) throw invalidConfig(failures);
  return {
    jiraSite: value.jiraSite.toLowerCase(),
    projectKey: value.projectKey,
    gitRemote: value.gitRemote,
    gitHost: value.gitHost,
    defaultBranch: value.defaultBranch,
    testCommand: value.testCommand,
    setupCommand: has('setupCommand') ? value.setupCommand : null,
    bugTypes: has('bugTypes') ? [...value.bugTypes] : ['Bug'],
    stepsField: has('stepsField') ? value.stepsField : null,
    extraProtectedPaths: has('extraProtectedPaths') ? [...value.extraProtectedPaths] : [],
    titleTemplate: has('titleTemplate') ? value.titleTemplate : DEFAULT_TITLE_TEMPLATE,
    prBody: has('prBody') ? value.prBody : 'empty',
  };
}

function isBugType(typeName, config) {
  if (typeof typeName !== 'string') return false;
  const wanted = typeName.toLowerCase();
  return config.bugTypes.some((name) => name.toLowerCase() === wanted);
}

// ---------------------------------------------------------------- git

// Keeps credentials written into a remote address out of messages. A user name
// or password may contain "@" or a quote, so each pattern runs to the last "@"
// before the path or white space.
function redact(text) {
  return text
    .replace(/(https?:\/\/)[^/\s]+@/gi, '$1***@')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/:\s]*):[^/\s]+@/gi, '$1:***@');
}

const oneLine = (text) => redact(String(text)).replace(/\s+/g, ' ').trim().slice(0, 500);

function runGit(deps, args) {
  return deps.exec('git', args, { cwd: deps.cwd });
}

function gitError(args, result) {
  if (result.code === 127) {
    return new T2prError('git-failed', 'git is not installed or not on PATH');
  }
  const detail = oneLine(result.stderr) || `exit code ${result.code}`;
  return new T2prError('git-failed', `git ${args.join(' ')} failed: ${detail}`);
}

function git(deps, args) {
  const result = runGit(deps, args);
  if (result.code !== 0) throw gitError(args, result);
  return result.stdout;
}

// git lists the main worktree first.
function mainCheckout(deps) {
  const out = git(deps, ['worktree', 'list', '--porcelain']);
  const first = /^worktree (.+?)\r?$/m.exec(out);
  if (!first) throw new T2prError('git-failed', 'git does not report a main worktree');
  return first[1];
}

function loadConfig(deps, { fetch = true } = {}) {
  // Callers compare against the freshly fetched default branch.
  if (fetch) git(deps, ['fetch', 'origin']);
  const file = path.join(mainCheckout(deps), CONFIG_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new T2prError('config-missing', `cannot read ${file} (create it there): ${error.code || oneLine(error.message)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch (error) {
    throw invalidConfig([`not valid JSON (${oneLine(error.message)})`]);
  }
  return validateConfig(parsed);
}

function assertOriginMatches(deps, gitRemote) {
  const failures = [];
  for (const [label, flags] of [['fetch', []], ['push', ['--push']]]) {
    // --all: origin may have several addresses, and a push goes to each.
    const out = git(deps, ['remote', 'get-url', ...flags, '--all', 'origin']);
    const urls = out.replace(/\r?\n$/, '').split(/\r?\n/);
    if (urls.length !== 1 || urls[0] !== gitRemote) {
      failures.push(
        `origin ${label} address is ${redact(urls.join(', '))}, expected ${redact(String(gitRemote))}`,
      );
    }
  }
  if (failures.length > 0) {
    throw new T2prError('remote-mismatch', failures.join('; '), failures);
  }
}

// ---------------------------------------------------------------- protected paths

const PROTECTED_PATHS = Object.freeze([
  // CI
  '.github/**', '.gitlab-ci.yml', '.gitlab/**', '.circleci/**', 'Jenkinsfile',
  'azure-pipelines.yml',
  // Build and install
  'Dockerfile*', 'docker-compose*', 'Makefile', '*.sh', '*.ps1', '*.cmd', '*.bat', 'gradlew',
  // Hooks
  '.husky/**', '.githooks/**', '.pre-commit-config.yaml',
  // Dependencies
  'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', '.npmrc', '*.csproj',
  'Directory.*.props', 'Directory.*.targets', 'nuget.config', 'packages.lock.json',
  'requirements*.txt', 'pyproject.toml', 'poetry.lock', 'setup.py', 'go.mod', 'go.sum',
  'Cargo.toml', 'Cargo.lock', 'pom.xml', 'build.gradle*', 'pubspec.yaml', 'pubspec.lock',
  'Gemfile', 'Gemfile.lock', '*.props', '*.targets', '*.fsproj', '*.vbproj', 'global.json',
  'settings.gradle*', 'composer.json', 'composer.lock', '.yarnrc.yml', '.pnpmfile.cjs',
  // Agent configuration
  '.claude/**', 'CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md', '.mcp.json', '.t2pr.json',
  // Secrets
  '.env*', '*.pem', '*.key', '*.pfx', 'appsettings*.json',
]);

// Lower-cased names of a path or pattern. A trailing "/" means everything inside.
function segments(text) {
  const parts = text.replace(/\\/g, '/').toLowerCase().split('/');
  const trailingSlash = parts[parts.length - 1] === '';
  const names = parts.filter((part) => part !== '' && part !== '.');
  if (trailingSlash && names.length > 0) names.push('**');
  return names;
}

function nameMatches(pattern, name) {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 's').test(name);
}

// "**" stands for zero or more names, so "x/**" also covers "x" itself, such as
// a symlink or submodule put where a protected folder would be.
function segmentsMatch(pattern, names) {
  if (pattern.length === 0) return names.length === 0;
  const [first, ...rest] = pattern;
  if (first === '**') {
    for (let skip = 0; skip <= names.length; skip += 1) {
      if (segmentsMatch(rest, names.slice(skip))) return true;
    }
    return false;
  }
  return names.length > 0 && nameMatches(first, names[0]) && segmentsMatch(rest, names.slice(1));
}

function isProtectedPath(filePath, extraProtectedPaths = []) {
  const names = segments(filePath);
  if (names.length === 0) return false;
  return [...PROTECTED_PATHS, ...extraProtectedPaths].some((pattern) => {
    const parts = segments(pattern);
    // Every pattern may match at any depth.
    return parts.length > 0 && segmentsMatch(['**', ...parts], names);
  });
}

function findProtectedPaths(paths, extraProtectedPaths = []) {
  return paths.filter((filePath) => isProtectedPath(filePath, extraProtectedPaths));
}

module.exports = {
  realDeps,
  stripBom,
  canonical,
  PLACEHOLDER_TOKEN,
  CONFIG_FILE,
  SETTINGS_FILE,
  IGNORE_ENTRIES,
  FIELDS,
  redact,
  oneLine,
  mainCheckout,
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  validateConfig,
  isBugType,
  assertOriginMatches,
  PROTECTED_PATHS,
  isProtectedPath,
  findProtectedPaths,
};
