'use strict';

/*
 * Reads one Jira ticket from the configured site. Spec: docs/designs/t2pr-start.md.
 *
 *   node scripts/jira-fetch.js <KEY>      run from the repository root
 *
 * stdout: one JSON object { key, site, account, type, summary, description,
 *         environment, steps, truncated }. stderr: one line on failure.
 * Exit codes: 0 success, 2 configuration or credentials missing (or a bad key),
 * 3 Jira refused the request or the issue was not found, 4 key does not belong
 * to the project, 5 not a bug, 6 network error, timeout, 429, 5xx or unreadable
 * response.
 */

const {
  realDeps,
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  isBugType,
  assertOriginMatches,
  PLACEHOLDER_TOKEN,
} = require('./lib/config');
const { JiraFailure, scrubber, getJson, cloudIdFor, authHeaders } = require('./lib/jira');

const MAX_FIELD_LENGTH = 30000;

class Failure extends Error {
  constructor(exitCode, reason) {
    super(reason);
    this.exitCode = exitCode;
  }
}

function credentials(env) {
  const names = ['T2PR_JIRA_EMAIL', 'T2PR_JIRA_TOKEN'];
  const missing = names.filter((name) => !String(env[name] || '').trim());
  if (missing.length > 0) {
    throw new Failure(2, `missing ${missing.join(' and ')}: set under env in .claude/settings.local.json`);
  }
  if (String(env.T2PR_JIRA_TOKEN).trim() === PLACEHOLDER_TOKEN) {
    throw new Failure(2, 'T2PR_JIRA_TOKEN is still the setup placeholder: replace it in .claude/settings.local.json and start a new session');
  }
  return { email: env.T2PR_JIRA_EMAIL, token: env.T2PR_JIRA_TOKEN };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Cuts to the limit without leaving half of a surrogate pair.
function cut(text) {
  const last = text.charCodeAt(MAX_FIELD_LENGTH - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_FIELD_LENGTH - 1 : MAX_FIELD_LENGTH;
  return text.slice(0, end);
}

async function fetchTicket(argv, deps, scrub) {
  if (argv.length !== 1) {
    throw new Failure(2, 'usage: jira-fetch.js <KEY> (exactly one issue key)');
  }
  const key = normalizeIssueKey(argv[0]);
  const { email, token } = credentials(deps.env);
  const config = loadConfig(deps);
  assertOriginMatches(deps, config.gitRemote);
  assertKeyInProject(key, config.projectKey);
  const site = config.jiraSite;

  const cloudId = await cloudIdFor(deps, site);

  const names = ['issuetype', 'summary', 'description', 'environment'];
  if (config.stepsField) names.push(config.stepsField);
  const issue = await getJson(
    deps,
    `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/2/issue/${key}?fields=${names.join(',')}`,
    authHeaders(email, token),
    `reading ${key} from ${site}`,
  );
  // A moved issue answers to its old key with its new one.
  if (typeof issue.key === 'string' && issue.key.toUpperCase() !== key) {
    const returned = scrub(issue.key).replace(/[\p{Cc}\s]+/gu, ' ').trim();
    throw new Failure(4, `asked for ${key} but Jira returned ${returned}: the issue may have moved`);
  }
  const { fields } = issue;
  if (!isObject(fields) || !isObject(fields.issuetype) || typeof fields.issuetype.name !== 'string') {
    throw new Failure(6, `reading ${key} from ${site}: unreadable response (no issue type)`);
  }
  const type = fields.issuetype.name;
  if (!isBugType(type, config)) {
    const shown = scrub(type).replace(/[\p{Cc}\s]+/gu, ' ').trim();
    throw new Failure(5, `${key} has type "${shown}", which is not a bug: not supported yet`);
  }

  const truncated = [];
  const textField = (name, id) => {
    // Jira may leave out a field the issue does not have.
    const value = id && fields[id] !== undefined ? fields[id] : null;
    if (value === null) return null;
    if (typeof value !== 'string') {
      const label = id === name ? name : `${name} (${id})`;
      throw new Failure(6, `${key}: the field ${label} is not text`);
    }
    // Scrubbed before cutting, so that no part of the token is left at the end.
    const text = scrub(value);
    if (text.length <= MAX_FIELD_LENGTH) return text;
    truncated.push(name);
    return cut(text);
  };

  return {
    key,
    site,
    account: scrub(email),
    type: scrub(type),
    summary: textField('summary', 'summary'),
    description: textField('description', 'description'),
    environment: textField('environment', 'environment'),
    steps: textField('steps', config.stepsField),
    truncated,
  };
}

async function run(argv, deps) {
  const scrub = scrubber(deps.env);
  try {
    const ticket = await fetchTicket(argv, deps, scrub);
    deps.stdout(`${JSON.stringify(ticket)}\n`);
    return 0;
  } catch (error) {
    let exitCode = 6;
    let reason = 'unexpected error';
    if (error instanceof Failure) {
      exitCode = error.exitCode;
      reason = error.message;
    } else if (error instanceof JiraFailure) {
      // A refusal or a redirect is final; anything else may pass.
      exitCode = error.kind === 'refused' || error.kind === 'redirect' ? 3 : 6;
      reason = error.message;
    } else if (error instanceof T2prError) {
      exitCode = error.code === 'key-mismatch' ? 4 : 2;
      reason = error.message;
    }
    deps.stderr(`${scrub(reason).replace(/[\r\n]+/g, ' ')}\n`);
    return exitCode;
  }
}

module.exports = { run };

if (require.main === module) {
  run(process.argv.slice(2), realDeps()).then((code) => {
    process.exitCode = code;
  });
}
