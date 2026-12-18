'use strict';

/*
 * Writes the local files /t2pr:start needs. Spec: docs/designs/t2pr-setup-doctor.md.
 *
 *   node scripts/setup.js --inspect          read-only: JSON of derived git values and file states
 *   node scripts/setup.js --plan  < answers  validate, print what would change, write nothing
 *   node scripts/setup.js         < answers  validate, then write
 *
 * Answers are one JSON object on stdin: jiraSite, projectKey, testCommand,
 * setupCommand?, featureTypes?, criteriaField?, gitRemote, gitHost,
 * defaultBranch, email, confirmEmailChange?, replaceExisting?,
 * allowSetupCommand?, allowTestCommand?. An absent featureTypes or
 * criteriaField keeps the value already in the file; [] or "" removes it.
 *
 * Exit 0 done or nothing to change, 2 refused or invalid input (nothing
 * written), 1 an I/O error while writing (the output lists what was written).
 * The Jira token is never asked for, written or printed.
 */

const fs = require('node:fs');
const path = require('node:path');

const {
  realDeps,
  T2prError,
  validateConfig,
  mainCheckout,
  canonical,
  stripBom,
  oneLine,
  redact,
  writeAtomic,
  FIELDS,
  PLACEHOLDER_TOKEN,
  CONFIG_FILE,
  SETTINGS_FILE,
  IGNORE_ENTRIES,
} = require('./lib/config');
const { tokenState, allowRuleProblem } = require('./lib/checks');

const OPTIONAL_KEPT = [
  'bugTypes',
  'featureTypes',
  'stepsField',
  'criteriaField',
  'extraProtectedPaths',
  'translationPaths',
  'titleTemplate',
  'featureTitleTemplate',
  'prBody',
];
const TMP_DIR = '.t2pr/tmp';

class Refusal extends Error {
  constructor(messages, exitCode = 2) {
    super(Array.isArray(messages) ? messages.join('; ') : messages);
    this.messages = Array.isArray(messages) ? messages : [messages];
    this.exitCode = exitCode;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value, name) => Object.prototype.hasOwnProperty.call(value, name);

// ---------------------------------------------------------------- git

function git(deps, args, cwd = deps.cwd) {
  return deps.exec('git', args, { cwd });
}

function gitOut(deps, args, cwd) {
  const result = git(deps, args, cwd);
  return result.code === 0 ? result.stdout.replace(/\r?\n$/, '') : null;
}

function preconditions(deps) {
  const rootOut = gitOut(deps, ['rev-parse', '--show-toplevel']);
  if (rootOut === null) throw new Refusal('this folder is not a git repository: run git init and add an origin remote first');
  const root = rootOut;
  const remotes = git(deps, ['remote', 'get-url', '--all', 'origin'], root);
  if (remotes.code !== 0) throw new Refusal('this repository has no remote named origin: add one first');
  const urls = remotes.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (urls.length !== 1) throw new Refusal('origin has several addresses: keep one before running setup');
  if (canonical(deps.cwd) !== canonical(root)) {
    throw new Refusal(`not at the repository root: start the session in ${root}`);
  }
  let main;
  try {
    main = mainCheckout(deps);
  } catch (error) {
    throw new Refusal(oneLine(error.message));
  }
  if (canonical(main) !== canonical(root)) {
    throw new Refusal(`this is a linked worktree: run setup in the main checkout ${main}`);
  }
  const remote = urls[0];
  // scheme://user:secret@host is refused; git@host:path and ssh://git@host/... are not.
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/:\s]*:[^/\s]*@/i.test(remote) || /^https?:\/\/[^/@\s]+@/i.test(remote)) {
    throw new Refusal('origin has credentials in its address: remove them (use a credential helper or SSH) and run setup again');
  }
  return { root, remote };
}

function hostOf(remote) {
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/.exec(remote);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) return scp[1].toLowerCase();
  try {
    return new URL(remote).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function derive(deps, root, remote) {
  const host = hostOf(remote);
  const gitHost = host === 'github.com' ? 'github' : host === 'gitlab.com' ? 'gitlab' : null;
  const head = gitOut(deps, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], root);
  return {
    gitRemote: remote,
    gitHost,
    defaultBranch: head ? head.replace(/^origin\//, '') : null,
    emailSuggestion: gitOut(deps, ['config', 'user.email'], root) || null,
  };
}

function trackedFiles(deps, root) {
  return [CONFIG_FILE, SETTINGS_FILE].filter(
    (file) => git(deps, ['ls-files', '--error-unmatch', '--', file], root).code === 0,
  );
}

// ---------------------------------------------------------------- files

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Refusal(`cannot read ${path.basename(file)}: ${error.code || 'error'}`);
  }
}

function readConfigFile(root) {
  const text = readText(path.join(root, CONFIG_FILE));
  if (text === null) return { state: 'absent' };
  let raw;
  try {
    raw = JSON.parse(stripBom(text));
  } catch {
    return { state: 'invalid', failures: ['not valid JSON'], raw: null };
  }
  try {
    validateConfig(raw);
    return { state: 'valid', raw };
  } catch (error) {
    if (!(error instanceof T2prError)) throw error;
    return { state: 'invalid', failures: error.failures, raw: isObject(raw) ? raw : null };
  }
}

function readSettingsFile(root) {
  const text = readText(path.join(root, SETTINGS_FILE));
  if (text === null) return { state: 'absent', text: null };
  try {
    const data = JSON.parse(stripBom(text));
    if (!isObject(data)) return { state: 'unparseable', text };
    return { state: 'present', data, text };
  } catch {
    return { state: 'unparseable', text };
  }
}

function inspect(deps) {
  const { root, remote } = preconditions(deps);
  const config = readConfigFile(root);
  const settings = readSettingsFile(root);
  const raw = config.raw && isObject(config.raw) ? config.raw : {};
  const settingsInfo = { state: settings.state };
  if (settings.state === 'present') {
    const env = isObject(settings.data.env) ? settings.data.env : {};
    settingsInfo.hasEmail = typeof env.T2PR_JIRA_EMAIL === 'string' && env.T2PR_JIRA_EMAIL.trim() !== '';
    settingsInfo.tokenState = tokenState(deps, root);
    settingsInfo.otherKeys = Object.keys(settings.data).filter((name) => name !== 'env' && name !== 'permissions');
  }
  return {
    ...derive(deps, root, remote),
    existing: {
      config: { state: config.state, ...(config.failures ? { failures: config.failures.map(oneLine) } : {}) },
      settings: settingsInfo,
    },
    tracked: trackedFiles(deps, root),
    unknownFields: Object.keys(raw).filter((name) => !has(FIELDS, name)),
    keptOptionalFields: OPTIONAL_KEPT.filter((name) => has(raw, name)),
  };
}

function normalizeSite(value, errors) {
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push('jiraSite is missing');
    return value;
  }
  const text = value.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if (url.username || url.password) {
      errors.push('jiraSite must not contain a user name or password');
      return text;
    }
    return url.hostname.toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

// ---------------------------------------------------------------- planning

function plan(deps, answers, rawInput) {
  const { root, remote } = preconditions(deps);
  const errors = [];
  const notes = [];

  const sessionToken = String(deps.env.T2PR_JIRA_TOKEN || '').trim();
  if (sessionToken !== '' && sessionToken !== PLACEHOLDER_TOKEN && rawInput.includes(sessionToken)) {
    throw new Refusal(
      'the answers contain your Jira token, which must never be pasted into chat. Nothing was written. Revoke that token at https://id.atlassian.com/manage-profile/security/api-tokens and create a new one',
    );
  }

  const tracked = trackedFiles(deps, root);
  if (tracked.length > 0) {
    throw new Refusal(
      `${tracked.join(' and ')} ${tracked.length > 1 ? 'are' : 'is'} tracked by git, so ignore rules do nothing. Run: git rm --cached ${tracked.join(' ')} (then commit), and run setup again`,
    );
  }

  const config = readConfigFile(root);
  if (config.state !== 'absent' && answers.replaceExisting !== true) {
    throw new Refusal(`${CONFIG_FILE} already exists: set replaceExisting to replace it, or run /t2pr:doctor`);
  }
  const existingRaw = config.raw && isObject(config.raw) ? config.raw : {};

  if (answers.gitRemote !== remote) errors.push('gitRemote must be exactly the address of origin');

  const candidate = {
    jiraSite: normalizeSite(answers.jiraSite, errors),
    projectKey: typeof answers.projectKey === 'string' ? answers.projectKey.trim().toUpperCase() : answers.projectKey,
    gitRemote: remote,
    gitHost: answers.gitHost,
    defaultBranch: answers.defaultBranch,
    setupCommand: typeof answers.setupCommand === 'string' && answers.setupCommand.trim() !== '' ? answers.setupCommand : undefined,
    testCommand: answers.testCommand,
  };
  for (const name of OPTIONAL_KEPT) if (has(existingRaw, name)) candidate[name] = existingRaw[name];
  // Unlike the other optional fields, the interview asks for these two.
  if (has(answers, 'featureTypes')) {
    const types = answers.featureTypes;
    if (Array.isArray(types) && types.length === 0) delete candidate.featureTypes;
    else candidate.featureTypes = Array.isArray(types) ? types.map((v) => (typeof v === 'string' ? v.trim() : v)) : types;
  }
  if (has(answers, 'criteriaField')) {
    const field = typeof answers.criteriaField === 'string' ? answers.criteriaField.trim() : answers.criteriaField;
    if (field === '') delete candidate.criteriaField;
    else candidate.criteriaField = field;
  }
  const dropped = Object.keys(existingRaw).filter((name) => !has(FIELDS, name));
  if (dropped.length > 0) notes.push(`a replace discards unknown fields: ${dropped.join(', ')}`);

  const ordered = {};
  for (const name of Object.keys(FIELDS)) if (candidate[name] !== undefined) ordered[name] = candidate[name];
  try {
    validateConfig(ordered);
  } catch (error) {
    if (!(error instanceof T2prError)) throw error;
    errors.push(...error.failures.map((text) => `${CONFIG_FILE}: ${text}`));
  }

  // Email.
  const email = typeof answers.email === 'string' ? answers.email.trim() : '';
  // eslint-disable-next-line no-control-regex
  if (!/^[^\s@\x00-\x1f]+@[^\s@\x00-\x1f]+$/.test(email)) errors.push('email must be an address such as you@example.com');

  // Allow rules come from the merged config, never from the answers.
  const rules = [];
  const skippedRules = [];
  for (const [flag, name] of [['allowSetupCommand', 'setupCommand'], ['allowTestCommand', 'testCommand']]) {
    if (answers[flag] !== true) continue;
    const command = ordered[name];
    if (typeof command !== 'string') {
      errors.push(`${flag} is set but ${name} is not`);
      continue;
    }
    const problem = allowRuleProblem(command);
    if (problem) skippedRules.push(`${name}: no allow rule written because it ${problem.reason}`);
    else rules.push({ name, rule: `Bash(${command})` });
  }

  // Settings.
  const settings = readSettingsFile(root);
  if (settings.state === 'unparseable') errors.push(`${SETTINGS_FILE} is not valid JSON: fix or remove it by hand`);
  const data = settings.state === 'present' ? settings.data : {};
  if (has(data, 'env') && !isObject(data.env)) errors.push(`${SETTINGS_FILE}: "env" must be an object`);
  if (has(data, 'permissions') && !isObject(data.permissions)) errors.push(`${SETTINGS_FILE}: "permissions" must be an object`);
  if (isObject(data.permissions) && has(data.permissions, 'allow') && !Array.isArray(data.permissions.allow)) {
    errors.push(`${SETTINGS_FILE}: "permissions.allow" must be a list`);
  }

  if (errors.length > 0) throw new Refusal(errors);

  const merged = settings.state === 'present' ? JSON.parse(JSON.stringify(data)) : {};
  merged.env = isObject(merged.env) ? merged.env : {};
  const oldEmail = typeof merged.env.T2PR_JIRA_EMAIL === 'string' ? merged.env.T2PR_JIRA_EMAIL : null;
  if (oldEmail === null || oldEmail === email || answers.confirmEmailChange === true) {
    merged.env.T2PR_JIRA_EMAIL = email;
  } else {
    notes.push('the settings file has a different email: kept (set confirmEmailChange to change it)');
  }
  const oldToken = typeof merged.env.T2PR_JIRA_TOKEN === 'string' ? merged.env.T2PR_JIRA_TOKEN.trim() : '';
  if (oldToken === '' || oldToken === PLACEHOLDER_TOKEN) merged.env.T2PR_JIRA_TOKEN = PLACEHOLDER_TOKEN;
  else notes.push('a real token is already in the settings file: kept');
  const written = [];
  if (rules.length > 0) {
    merged.permissions = isObject(merged.permissions) ? merged.permissions : {};
    merged.permissions.allow = Array.isArray(merged.permissions.allow) ? merged.permissions.allow : [];
    for (const { name, rule } of rules) {
      if (!merged.permissions.allow.includes(rule)) merged.permissions.allow.push(rule);
      written.push(name);
    }
  }

  // .gitignore.
  const ignoreText = readText(path.join(root, '.gitignore'));
  const lines = (ignoreText || '').split(/\r?\n/);
  const missing = IGNORE_ENTRIES.filter((entry) => !lines.includes(entry));
  let newIgnore = ignoreText === null ? '' : ignoreText;
  if (missing.length > 0) {
    const eol = newIgnore.includes('\r\n') ? '\r\n' : '\n';
    if (newIgnore === '') newIgnore = `${missing.join('\n')}\n`;
    else if (/\n$/.test(newIgnore)) newIgnore += `${missing.join(eol)}${eol}`;
    else newIgnore += `${eol}${missing.join(eol)}`;
  }

  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  const files = [
    { name: '.gitignore', file: path.join(root, '.gitignore'), old: ignoreText, content: ignoreText === null && missing.length === 0 ? null : newIgnore, secret: false },
    { name: CONFIG_FILE, file: path.join(root, CONFIG_FILE), old: readText(path.join(root, CONFIG_FILE)), content: json(ordered), secret: false },
    { name: SETTINGS_FILE, file: path.join(root, SETTINGS_FILE), old: settings.text, content: json(merged), secret: true },
  ];
  for (const f of files) {
    if (f.content === null) f.content = '';
    f.action = f.old === null ? 'created' : f.old === f.content ? 'unchanged' : 'updated';
  }
  return { root, files, notes, written, skippedRules, missingIgnore: missing };
}

// ---------------------------------------------------------------- writing

function apply(deps, p) {
  const fsx = deps.fs || fs;
  const leftovers = [];
  const done = [];
  const pending = p.files.filter((f) => f.action !== 'unchanged');
  const status = () => p.files.map((f) => `${f.name}: ${f.action === 'unchanged' || done.includes(f.name) ? f.action : 'not written'}`);
  const fail = (error, extra = []) => {
    const lines = [`write failed: ${oneLine(error.message)}`, ...status(), ...extra];
    for (const tmp of leftovers) lines.push(`a temporary file was left behind: ${tmp}`);
    throw new Refusal(lines, 1);
  };

  const gitignore = pending.find((f) => f.name === '.gitignore');
  const tmpRoot = path.join(p.root, TMP_DIR);
  try {
    // The .gitignore holds no secret, so its temp file may sit next to it.
    if (gitignore) {
      writeAtomic(fsx, gitignore.file, gitignore.content, p.root, leftovers);
      done.push(gitignore.name);
    }
  } catch (error) {
    fail(error);
  }

  for (const probe of ['.t2pr.json', '.t2pr/tmp/x', SETTINGS_FILE]) {
    const result = git(deps, ['check-ignore', '-q', '--', probe], p.root);
    if (result.code !== 0) {
      throw new Refusal(
        [`${probe} is not ignored by git after updating .gitignore (a negation rule or a parent folder?). Nothing else was written.`, ...status()],
        2,
      );
    }
  }

  for (const f of pending.filter((x) => x.name !== '.gitignore')) {
    try {
      if (f.secret) {
        // Claude Code also writes this file.
        const now = readText(f.file);
        if (now !== f.old) {
          throw new Error(`${f.name} changed while setup ran; run setup again`);
        }
      }
      writeAtomic(fsx, f.file, f.content, tmpRoot, leftovers);
      done.push(f.name);
    } catch (error) {
      fail(error);
    }
  }
  return leftovers;
}

// ---------------------------------------------------------------- output

function summary(p, leftovers) {
  const lines = [];
  for (const f of p.files) lines.push(`${f.name}: ${f.action}`);
  // Not the rule itself: the command could hold a credential.
  for (const name of p.written) lines.push(`allow rule written for ${name}`);
  for (const reason of p.skippedRules) lines.push(`skipped: ${reason}`);
  for (const note of p.notes) lines.push(`note: ${note}`);
  for (const tmp of leftovers) lines.push(`a temporary file was left behind: ${tmp}`);
  lines.push(
    'Setup does not check that Jira works: /t2pr:doctor does.',
    `Optional fields (${OPTIONAL_KEPT.join(', ')}) use defaults: see docs/start-setup.md.`,
    '',
    'Next:',
    '1. Create a Jira API token with scope read:jira-work and an expiry date: https://id.atlassian.com/manage-profile/security/api-tokens',
    `2. Paste it over the placeholder at env.T2PR_JIRA_TOKEN in ${SETTINGS_FILE} (edit the file yourself; never paste the token into chat)`,
    '3. Restart Claude Code (the env block is read when a session starts; the start guard also stays active in this one)',
    '4. Run /t2pr:doctor',
  );
  return lines;
}

// ---------------------------------------------------------------- run

function run(argv, deps) {
  const out = (lines) => deps.stdout(`${lines.map((line) => redact(String(line))).join('\n')}\n`);
  const err = (lines) => deps.stderr(`${lines.map((line) => `setup: ${oneLine(line)}`).join('\n')}\n`);
  try {
    const flags = new Set(argv);
    if (flags.has('--inspect')) {
      deps.stdout(`${JSON.stringify(inspect(deps))}\n`);
      return 0;
    }
    const rawInput = String(deps.readStdin ? deps.readStdin() : '');
    let answers;
    try {
      answers = JSON.parse(rawInput);
    } catch {
      throw new Refusal('expected the answers as one JSON object on standard input');
    }
    if (!isObject(answers)) throw new Refusal('expected the answers as one JSON object on standard input');
    const p = plan(deps, answers, rawInput);
    if (flags.has('--plan')) {
      out(['setup --plan: nothing written', ...p.files.map((f) => `${f.name}: would be ${f.action}`), ...p.notes.map((n) => `note: ${n}`)]);
      return 0;
    }
    const leftovers = apply(deps, p);
    out(summary(p, leftovers));
    return 0;
  } catch (error) {
    if (error instanceof Refusal) {
      err(error.messages);
      return error.exitCode;
    }
    err([`unexpected error: ${error && error.message}`]);
    return 1;
  }
}

module.exports = { run };

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2), realDeps());
}
