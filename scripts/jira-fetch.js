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
} = require('./lib/config');

const TIMEOUT_MS = 30000;
const MAX_FIELD_LENGTH = 30000;

class Failure extends Error {
  constructor(exitCode, reason) {
    super(reason);
    this.exitCode = exitCode;
  }
}

// Removes the token, raw and as sent in the Authorization header, from a string.
function scrubber(env) {
  const token = env.T2PR_JIRA_TOKEN;
  if (!token) return (text) => text;
  const basic = Buffer.from(`${env.T2PR_JIRA_EMAIL || ''}:${token}`).toString('base64');
  // The last form is the token as it looks inside a quoted JSON string.
  const secrets = [basic, token, JSON.stringify(token).slice(1, -1)];
  return (text) => secrets.reduce((result, secret) => result.split(secret).join('[redacted]'), text);
}

function credentials(env) {
  const names = ['T2PR_JIRA_EMAIL', 'T2PR_JIRA_TOKEN'];
  const missing = names.filter((name) => !String(env[name] || '').trim());
  if (missing.length > 0) {
    throw new Failure(2, `missing ${missing.join(' and ')}: set under env in .claude/settings.local.json`);
  }
  return { email: env.T2PR_JIRA_EMAIL, token: env.T2PR_JIRA_TOKEN };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// One GET that must answer 200 with a JSON object. No message quotes the
// response or an exception text, since either may echo the credentials.
async function getJson(deps, url, headers, what) {
  let response;
  try {
    response = await deps.request(url, { headers, timeoutMs: TIMEOUT_MS });
  } catch (error) {
    if (error && error.code === 'ETIMEDOUT') {
      throw new Failure(6, `${what}: the request timed out`);
    }
    const code = error && /^[A-Z][A-Z0-9_]*$/.test(error.code) ? ` (${error.code})` : '';
    throw new Failure(6, `${what}: network error${code}`);
  }
  const { status, body } = response;
  if (status >= 300 && status < 400) {
    throw new Failure(3, `${what}: Jira answered with a redirect (HTTP ${status}), which is not followed`);
  }
  if (status === 408 || status === 429 || status >= 500) {
    throw new Failure(6, `${what}: Jira is unavailable or limiting requests (HTTP ${status})`);
  }
  if (status >= 400) {
    throw new Failure(3, `${what}: Jira refused the request or did not find it (HTTP ${status})`);
  }
  let parsed;
  try {
    parsed = status === 200 ? JSON.parse(body) : undefined;
  } catch {
    // Reported below.
  }
  if (!isObject(parsed)) throw new Failure(6, `${what}: unreadable response (HTTP ${status})`);
  return parsed;
}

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

  // No credentials here: this request only finds the cloud id.
  const tenant = await getJson(
    deps,
    `https://${site}/_edge/tenant_info`,
    { Accept: 'application/json' },
    `reading the cloud id of ${site}`,
  );
  // It becomes part of the address that receives the token.
  if (typeof tenant.cloudId !== 'string' || !/^[A-Za-z0-9-]+$/.test(tenant.cloudId)) {
    throw new Failure(6, `reading the cloud id of ${site}: unreadable response (no cloudId)`);
  }

  const names = ['issuetype', 'summary', 'description', 'environment'];
  if (config.stepsField) names.push(config.stepsField);
  const issue = await getJson(
    deps,
    `https://api.atlassian.com/ex/jira/${tenant.cloudId}/rest/api/2/issue/${key}?fields=${names.join(',')}`,
    {
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
    },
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
