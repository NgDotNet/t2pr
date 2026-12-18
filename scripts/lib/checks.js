'use strict';

/*
 * Named checks shared by preflight.js (the GATING subset) and doctor.js (ALL).
 * Spec: docs/designs/t2pr-setup-doctor.md, "Shared checks".
 *
 * Exports
 *
 *   ALL, GATING -> arrays of { id, label?, run(ctx) }
 *     label is what preflight prints under "not checked:" when the check is
 *     skipped. GATING is a subset of ALL, in preflight's order.
 *
 *   runChecks(list, ctx) -> Promise<results>, runChecksSync(list, ctx) -> results
 *     (the sync form is for GATING, whose checks make no request)
 *     Runs each check in order and never stops at a failure. A check that
 *     throws is reported as a failed "unexpected error". Each result is
 *     { id, label, status, detail, fix, failures }; status is ok, fail, warn
 *     or skipped; failures lists every problem of a failed check.
 *
 *   makeContext(deps, options) -> ctx
 *     options: argv (list or undefined), fetch (default true), network
 *     (default true; false skips gh and the live Jira check).
 *
 *   readSettings(deps, root) -> { state: 'absent' | 'unparseable' | 'ok', data?, text? }
 *   tokenState(deps, root) -> 'placeholder' | 'differs' | 'match' | 'unset' | 'absent'
 *   allowRuleProblem(command) -> { reason, blocked }, or null when a rule may be
 *     written. reason is a predicate whose subject is the command: "contains
 *     ...". blocked is true when the start guard would deny the command.
 *
 * No result ever holds the email, the token or a response body.
 */

const fs = require('node:fs');
const path = require('node:path');

const {
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  assertOriginMatches,
  PLACEHOLDER_TOKEN,
  SETTINGS_FILE,
  CONFIG_FILE,
  oneLine,
  canonical,
  stripBom,
} = require('./config');
const { findBlocked, programName, bashWords } = require('../guard');
const { liveCheck } = require('./jira');

const PLACEHOLDER_FAILURE = `T2PR_JIRA_TOKEN is still the setup placeholder (replace it, then start a new session)`;

// ---------------------------------------------------------------- helpers

const ok = (id, detail = 'ok') => ({ id, status: 'ok', detail });
const fail = (id, detail, fix, failures) => ({ id, status: 'fail', detail, fix, failures: failures || [detail] });
const warn = (id, detail, fix) => ({ id, status: 'warn', detail, fix });
const skipped = (id, detail = 'skipped because an earlier check failed') => ({ id, status: 'skipped', detail });

const sessionValue = (ctx, name) => String(ctx.deps.env[name] || '').trim();
const git = (ctx, args, cwd = ctx.deps.cwd) => ctx.deps.exec('git', args, { cwd });
const gitDetail = (result) => oneLine(result.stderr) || `exit code ${result.code}`;
const passed = (ctx, id) => ctx.results[id] && ctx.results[id].status === 'ok';

function makeContext(deps, options = {}) {
  return {
    deps,
    argv: options.argv,
    fetch: options.fetch !== false,
    network: options.network !== false,
    results: {},
    key: undefined,
    config: undefined,
    root: undefined,
  };
}

function readSettings(deps, root) {
  return readSettingsAt(path.join(root, SETTINGS_FILE));
}

function readSettingsAt(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    return { state: 'unparseable', text: undefined };
  }
  try {
    const data = JSON.parse(stripBom(text));
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return { state: 'unparseable', text };
    return { state: 'ok', data, text };
  } catch {
    return { state: 'unparseable', text };
  }
}

// Compares by equality; the value itself never leaves this function.
function tokenState(deps, root) {
  const settings = readSettings(deps, root);
  if (settings.state === 'absent') return 'absent';
  if (settings.state !== 'ok') return 'unparseable';
  const env = settings.data.env;
  const value = env && typeof env === 'object' && typeof env.T2PR_JIRA_TOKEN === 'string' ? env.T2PR_JIRA_TOKEN.trim() : '';
  if (value === '') return 'unset';
  if (value === PLACEHOLDER_TOKEN) return 'placeholder';
  return value === String(deps.env.T2PR_JIRA_TOKEN || '').trim() ? 'match' : 'differs';
}

const INLINE_CODE = [
  [new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']), /^-[a-z]*c/i],
  [new Set(['powershell', 'pwsh']), /^(--?|\/)(c|co|com[a-z]*|cwa|e|ec|en[a-z]*)$/i],
  [new Set(['cmd']), /^\/[ckr]$/i],
  [new Set(['node', 'nodejs', 'deno', 'bun']), /^(-[a-z]*[ep]|--(eval|print)(=.*)?|eval)$/],
  // Flags can be joined, as in -Ic or -lne. A letter that takes a value ends the
  // group, so -mcoverage and -Itest are not inline code.
  [new Set(['python', 'python3', 'py']), /^-[a-ln-zA-VY-Z]*c/],
  [new Set(['perl']), /^-[^\WCDFIMmVx]*[eE]/],
  [new Set(['ruby']), /^-[^\WCEFIKTWrx]*e/],
  // env -S splits one string into a command, which the word check cannot see.
  [new Set(['env']), /^(-[a-z0-9]*S|--(s|sp|spl[a-z-]*)(=|$))/],
];

// Programs that download and run a package, and the subcommands that do it.
const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const PACKAGE_RUN = [
  [new Set(['npm']), /^(exec|x)$/],
  [new Set(['pnpm', 'yarn']), /^dlx$/],
  [new Set(['bun']), /^x$/],
];

// Why the start guard would deny this command, or null. Setup and test commands
// run in Bash, so only the Bash reading can block them.
function guardProblem(command) {
  try {
    const blocked = findBlocked(command, 'bash');
    return blocked ? `contains "${blocked}", which the start guard blocks` : null;
  } catch {
    return 'cannot be read by the start guard, which then blocks it';
  }
}

// A command that is safe in Bash but pushes when read as PowerShell gets no rule.
function powershellProblem(command) {
  try {
    const blocked = findBlocked(command, 'ps');
    return blocked ? `contains "${blocked}" when read as PowerShell` : null;
  } catch {
    return null;
  }
}

// Why setup would not write an allow rule for this command, or null.
function allowRuleProblem(command) {
  // First, because a blocked command needs different advice from the rest.
  const blocked = guardProblem(command);
  if (blocked) return { reason: blocked, blocked: true };
  const reason = unsafeRuleReason(command) || powershellProblem(command);
  return reason ? { reason, blocked: false } : null;
}

function unsafeRuleReason(command) {
  if (/[*()\n\r;|&<>`$]/.test(command)) {
    return 'contains shell characters';
  }
  // The guard's own parser, so quotes and escapes are read as Bash reads them.
  // guardProblem has already refused a command that it cannot read.
  const words = bashWords(command);
  if (/^((builtin|command) )*eval( |$)/.test(words.join(' '))) return 'runs inline code with eval';
  // Any word may name the program, because env, command, nohup and similar
  // programs run another one. Refusing too much only costs a prompt.
  for (const [index, word] of words.entries()) {
    const program = programName(word).replace(/\.(cmd|bat|ps1)$/, '');
    const args = words.slice(index + 1);
    // What follows "--" belongs to the script, as in npm run test -- x.
    const ownArgs = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
    const matches = ([names, pattern]) => names.has(program) && args.some((arg) => pattern.test(arg));
    if (PACKAGE_RUNNERS.has(program) || PACKAGE_RUN.some(([names, pattern]) => names.has(program) && ownArgs.some((arg) => pattern.test(arg)))) {
      return `uses ${program} to run a package, which may be code that is not in the project`;
    }
    if (INLINE_CODE.some(matches)) return `runs inline code with ${program}`;
  }
  return null;
}

// ---------------------------------------------------------------- checks

function keyArgument(ctx) {
  const { argv } = ctx;
  if (argv === undefined) return skipped('key-argument', 'no key given');
  try {
    if (argv.length !== 1) {
      throw new T2prError('invalid-key', `expected one issue key such as APP-12, got ${argv.length} arguments`);
    }
    ctx.key = normalizeIssueKey(argv[0]);
    return ok('key-argument');
  } catch (error) {
    return fail('key-argument', oneLine(error.message), 'pass one issue key such as APP-12');
  }
}

function credential(id, name) {
  return (ctx) => {
    const value = sessionValue(ctx, name);
    if (value === '') {
      return fail(
        id,
        `${name} is missing (set it under "env" in ${SETTINGS_FILE})`,
        `add ${name} under "env" in ${SETTINGS_FILE}, then start a new session`,
      );
    }
    if (name === 'T2PR_JIRA_TOKEN' && value === PLACEHOLDER_TOKEN) {
      return fail(
        id,
        PLACEHOLDER_FAILURE,
        `replace the placeholder at env.T2PR_JIRA_TOKEN in ${SETTINGS_FILE} with your token, then restart Claude Code`,
      );
    }
    return ok(id, 'set');
  };
}

function gitCheck(ctx) {
  const result = git(ctx, ['--version']);
  if (result.code === 127) return fail('git', 'git is not installed or not on PATH', 'install git');
  if (result.code !== 0) return fail('git', `git does not run: ${gitDetail(result)}`, 'repair the git install');
  return ok('git', oneLine(result.stdout));
}

function configCheck(ctx) {
  if (!passed(ctx, 'git')) return skipped('config');
  try {
    ctx.config = loadConfig(ctx.deps, { fetch: ctx.fetch });
    return ok('config', `${ctx.config.projectKey} on ${ctx.config.jiraSite}`);
  } catch (error) {
    if (!(error instanceof T2prError)) throw error;
    const failures = error.failures.map((text) => (error.code === 'config-invalid' ? `${CONFIG_FILE}: ${text}` : text));
    return fail('config', failures.join('; '), `run /t2pr:setup, or fix ${CONFIG_FILE}`, failures);
  }
}

function repoRoot(ctx) {
  if (!passed(ctx, 'git')) return skipped('repo-root');
  const result = git(ctx, ['rev-parse', '--show-toplevel']);
  if (result.code !== 0) {
    const detail = `not in a git work tree: ${gitDetail(result)}`;
    return fail('repo-root', detail, 'run from inside the repository');
  }
  ctx.root = result.stdout.replace(/\r?\n$/, '');
  return ok('repo-root', ctx.root);
}

function atRoot(ctx) {
  if (ctx.root === undefined) return skipped('at-root');
  // From a subfolder, the worktree would be outside the working directory
  // and Claude Code would ask for permission to use it.
  if (canonical(ctx.deps.cwd) !== canonical(ctx.root)) {
    return fail('at-root', `not at the repository root: start the session in ${ctx.root}`, `start Claude Code in ${ctx.root}`);
  }
  return ok('at-root');
}

function ignoreCheck(id, label, paths) {
  return (ctx) => {
    if (ctx.root === undefined) return skipped(id);
    const name = ctx.key || 'KEY';
    // git does not report a committed file as ignored, so that fails too.
    for (const file of paths(name)) {
      const result = git(ctx, ['check-ignore', '-q', '--', file], ctx.root);
      if (result.code === 1) {
        return fail(
          id,
          `${label} is not ignored by git (add it to .gitignore; if it is committed, untrack it)`,
          'run /t2pr:setup, or add it to .gitignore and run git rm --cached on it if it is committed',
        );
      }
      if (result.code !== 0) {
        return fail(id, `cannot check whether ${label} is ignored: ${gitDetail(result)}`, 'check that git works in this folder');
      }
    }
    return ok(id);
  };
}

function tracked(ctx) {
  if (ctx.root === undefined) return skipped('tracked');
  const names = [];
  for (const file of [CONFIG_FILE, SETTINGS_FILE]) {
    if (git(ctx, ['ls-files', '--error-unmatch', '--', file], ctx.root).code === 0) names.push(file);
  }
  if (names.length === 0) return ok('tracked');
  return fail('tracked', `committed to git: ${names.join(', ')}`, `run git rm --cached ${names.join(' ')}, then commit`);
}

function originCheck(ctx) {
  if (ctx.config === undefined) return skipped('origin');
  try {
    assertOriginMatches(ctx.deps, ctx.config.gitRemote);
    return ok('origin');
  } catch (error) {
    if (!(error instanceof T2prError)) throw error;
    return fail('origin', error.failures.join('; '), `make origin equal gitRemote in ${CONFIG_FILE}`, error.failures);
  }
}

function keyPrefix(ctx) {
  if (ctx.argv === undefined) return skipped('key-prefix', 'no key given');
  if (ctx.config === undefined || ctx.key === undefined) return skipped('key-prefix');
  try {
    assertKeyInProject(ctx.key, ctx.config.projectKey);
    return ok('key-prefix');
  } catch (error) {
    if (!(error instanceof T2prError)) throw error;
    return fail('key-prefix', error.message, `use a key of project ${ctx.config.projectKey}`);
  }
}

function ghCheck(ctx) {
  if (ctx.config === undefined || ctx.config.gitHost !== 'github') return skipped('gh', 'GitHub projects only');
  if (!ctx.network) return skipped('gh', 'skipped by --no-network');
  const result = ctx.deps.exec('gh', ['repo', 'view', '--json', 'nameWithOwner'], { cwd: ctx.deps.cwd });
  if (result.code === 127) return fail('gh', 'gh is not installed or not on PATH', 'install gh and run gh auth login');
  if (result.code !== 0) {
    return fail('gh', `gh repo view cannot read the repository: ${gitDetail(result)}`, 'run gh auth status, and gh auth switch if needed');
  }
  return ok('gh');
}

function nodeVersion(ctx) {
  const major = Number(String(ctx.deps.nodeVersion || process.versions.node).split('.')[0]);
  if (major >= 18) return ok('node-version', `node ${major}`);
  return fail('node-version', `Node ${major} is too old`, 'install Node.js 18 or later');
}

function tokenStateCheck(ctx) {
  if (ctx.root === undefined) return skipped('token-state');
  const state = tokenState(ctx.deps, ctx.root);
  const result = describeTokenState(state);
  result.state = state;
  return result;
}

function describeTokenState(state) {
  const file = `env.T2PR_JIRA_TOKEN in ${SETTINGS_FILE}`;
  switch (state) {
    case 'placeholder':
      return fail('token-state', `${SETTINGS_FILE} still holds the placeholder`, `replace the placeholder at ${file} with your token, then restart Claude Code`);
    case 'differs':
      return warn('token-state', `${SETTINGS_FILE} holds a different token than this session`, 'restart Claude Code');
    case 'match':
      return ok('token-state', 'the settings file matches this session');
    case 'unparseable':
      return fail('token-state', `${SETTINGS_FILE} is not valid JSON`, 'fix the file by hand');
    case 'absent':
      return warn('token-state', `${SETTINGS_FILE} does not exist`, 'run /t2pr:setup');
    default:
      return warn('token-state', `${file} is not set`, 'run /t2pr:setup, then paste your token');
  }
}

// The settings files whose allow rules apply: local, shared project, user.
function allowRuleFiles(deps, root) {
  const files = [path.join(root, SETTINGS_FILE), path.join(root, '.claude', 'settings.json')];
  const home = process.platform === 'win32' ? deps.env.USERPROFILE : deps.env.HOME;
  const userDir = deps.env.CLAUDE_CONFIG_DIR || (home && path.join(home, '.claude'));
  if (userDir) files.push(path.join(userDir, 'settings.json'));
  return [...new Set(files)];
}

// Relative to the root when the file is inside it, such as .claude/settings.json.
function displayPath(root, file) {
  const relative = path.relative(root, file);
  return relative.startsWith('..') || path.isAbsolute(relative) ? file : relative.replace(/\\/g, '/');
}

function allowList(settings) {
  const permissions = settings.state === 'ok' ? settings.data.permissions : undefined;
  return permissions && Array.isArray(permissions.allow) ? permissions.allow : [];
}

// Looks for the exact rule only: it does not reproduce Claude Code's matching.
// Messages never quote the command, which could hold a credential.
function allowRules(ctx) {
  if (ctx.root === undefined || ctx.config === undefined) return skipped('allow-rules');
  const allow = allowRuleFiles(ctx.deps, ctx.root).flatMap((file) => allowList(readSettingsAt(file)));
  const problems = [];
  const blocked = [];
  const refused = [];
  const missing = [];
  for (const [name, command] of [['setupCommand', ctx.config.setupCommand], ['testCommand', ctx.config.testCommand]]) {
    if (command === null) continue;
    const problem = allowRuleProblem(command);
    if (problem) {
      (problem.blocked ? blocked : refused).push(name);
      problems.push(`${name} ${problem.reason}, so setup did not add an allow rule for it`);
    } else if (!allow.includes(`Bash(${command})`)) {
      missing.push(name);
      problems.push(`${name}: no exact allow rule in local, project or user settings; you may be prompted`);
    }
  }
  if (problems.length === 0) return ok('allow-rules');
  const fixes = [];
  if (blocked.length > 0) {
    fixes.push(`change ${blocked.join(' and ')} in ${CONFIG_FILE}: /t2pr:start will block it, with no prompt to accept`);
  }
  if (refused.length > 0) {
    fixes.push(`for ${refused.join(' and ')}, use a single command, such as a package script, in ${CONFIG_FILE}, or accept the prompt`);
  }
  if (missing.length > 0) {
    fixes.push(`for ${missing.join(' and ')}, the rule is optional: to avoid a prompt, add "Bash(<command>)", with the command exactly as in ${CONFIG_FILE}, to permissions.allow in ${SETTINGS_FILE}`);
  }
  const report = blocked.length > 0 ? fail : warn;
  return report('allow-rules', problems.join('; '), fixes.join('; '));
}

function pushRule(ctx) {
  if (ctx.root === undefined) return skipped('push-rule');
  const isPush = (rule) => typeof rule === 'string' && /^Bash\(\s*git\s+push\b/.test(rule);
  const files = allowRuleFiles(ctx.deps, ctx.root)
    .filter((file) => allowList(readSettingsAt(file)).some(isPush))
    .map((file) => displayPath(ctx.root, file));
  if (files.length === 0) return ok('push-rule');
  return warn('push-rule', `permissions.allow has a git push rule in ${files.join(', ')}`, 'remove it: publish.js is the only way /t2pr:start pushes');
}

function worktrees(ctx) {
  if (!passed(ctx, 'git') || ctx.root === undefined) return skipped('worktrees');
  const result = git(ctx, ['worktree', 'list', '--porcelain'], ctx.root);
  if (result.code !== 0) return skipped('worktrees', 'git worktree list failed');
  const found = [...result.stdout.matchAll(/^branch refs\/heads\/(t2pr\/.+?)\r?$/gm)].map((m) => m[1]);
  if (found.length === 0) return ok('worktrees');
  return warn('worktrees', `leftover worktrees: ${found.join(', ')}`, 'continue each with /t2pr:start <KEY> in a new session; to discard one, run git worktree remove --force <path> and git branch -D <branch>, which delete its unpushed commits');
}

async function liveJira(ctx) {
  const needed = ['config', 'email', 'token', 'origin'];
  if (needed.some((id) => !passed(ctx, id))) return skipped('live-jira');
  if (!ctx.network) return skipped('live-jira', 'skipped by --no-network');
  const state = ctx.results['token-state'] && ctx.results['token-state'].state;
  if (state === 'differs') {
    const result = skipped('live-jira', 'the settings file holds a different token than this session');
    result.fix = 'restart Claude Code';
    return result;
  }
  const { outcome, detail } = await liveCheck(ctx.deps, ctx.config, sessionValue(ctx, 'T2PR_JIRA_EMAIL'), sessionValue(ctx, 'T2PR_JIRA_TOKEN'));
  switch (outcome) {
    case 'ok':
      return ok('live-jira', detail);
    case 'bad-credentials':
      return fail('live-jira', detail, 'check T2PR_JIRA_EMAIL, create a new token if it expired, then restart Claude Code');
    case 'wrong-site':
      return fail('live-jira', detail, `fix jiraSite in ${CONFIG_FILE}`);
    case 'no-permission':
      return warn('live-jira', detail, 'check that the token has the read:jira-work scope and the account can browse the project');
    case 'project-not-found':
    case 'project-not-visible': {
      const report = outcome === 'project-not-found' ? fail : warn;
      return report(
        'live-jira',
        detail,
        `check projectKey in ${CONFIG_FILE}, that the token has the read:jira-work scope and that the account can browse the project`,
      );
    }
    default: {
      const fix = outcome === 'query-rejected' ? `check projectKey in ${CONFIG_FILE}; if it is right, try again later` : 'try again later';
      const result = warn('live-jira', detail, fix);
      result.couldNotCheck = true;
      return result;
    }
  }
}

const KEY_ARGUMENT = { id: 'key-argument', run: keyArgument };
const EMAIL = { id: 'email', run: credential('email', 'T2PR_JIRA_EMAIL') };
const TOKEN = { id: 'token', run: credential('token', 'T2PR_JIRA_TOKEN') };
const GIT = { id: 'git', run: gitCheck };
const CONFIG = { id: 'config', label: '.t2pr.json', run: configCheck };
const REPO_ROOT = { id: 'repo-root', label: 'ignored paths', run: repoRoot };
const AT_ROOT = { id: 'at-root', run: atRoot };
const IGNORE_CONFIG = { id: 'ignore-config', run: ignoreCheck('ignore-config', '.t2pr.json', () => ['.t2pr.json']) };
const IGNORE_RUNS = {
  id: 'ignore-runs',
  run: ignoreCheck('ignore-runs', '.t2pr/', (name) => [`.t2pr/runs/${name}/report.md`, `.t2pr/worktrees/${name}`]),
};
const IGNORE_SETTINGS = { id: 'ignore-settings', run: ignoreCheck('ignore-settings', SETTINGS_FILE, () => [SETTINGS_FILE]) };
const ORIGIN = { id: 'origin', label: 'origin address', run: originCheck };
const KEY_PREFIX = { id: 'key-prefix', label: 'key prefix', run: keyPrefix };
const GH = { id: 'gh', label: 'gh (GitHub only)', run: ghCheck };

// preflight's order, and the labels it prints under "not checked".
const GATING = [
  KEY_ARGUMENT, EMAIL, TOKEN, GIT, CONFIG, REPO_ROOT, AT_ROOT,
  IGNORE_CONFIG, IGNORE_RUNS, IGNORE_SETTINGS, ORIGIN, KEY_PREFIX, GH,
];

const ALL = [
  { id: 'node-version', run: nodeVersion },
  ...GATING,
  { id: 'tracked', run: tracked },
  { id: 'token-state', run: tokenStateCheck },
  { id: 'allow-rules', run: allowRules },
  { id: 'push-rule', run: pushRule },
  { id: 'worktrees', run: worktrees },
  { id: 'live-jira', run: liveJira },
];

function record(ctx, check, result) {
  result.label = check.label;
  ctx.results[check.id] = result;
  return result;
}

function crashed(check, error) {
  const detail = `unexpected error: ${oneLine(error && error.message)}`;
  return fail(check.id, detail, 'report this as a bug', [detail]);
}

// For lists whose checks are all synchronous (GATING).
function runChecksSync(list, ctx) {
  return list.map((check) => {
    try {
      return record(ctx, check, check.run(ctx));
    } catch (error) {
      return record(ctx, check, crashed(check, error));
    }
  });
}

async function runChecks(list, ctx) {
  const results = [];
  for (const check of list) {
    try {
      results.push(record(ctx, check, await check.run(ctx)));
    } catch (error) {
      results.push(record(ctx, check, crashed(check, error)));
    }
  }
  return results;
}

module.exports = {
  ALL,
  GATING,
  runChecks,
  runChecksSync,
  makeContext,
  readSettings,
  tokenState,
  allowRuleProblem,
  PLACEHOLDER_FAILURE,
};
