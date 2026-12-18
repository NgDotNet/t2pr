'use strict';

/*
 * Jira transport shared by jira-fetch.js, jira-questions.js and doctor.js.
 * Spec: docs/designs/t2pr-setup-doctor.md, "Live Jira check", and
 * docs/designs/t2pr-start-features.md.
 *
 * Exports
 *
 *   JiraFailure(kind, status, message)
 *     kind is 'redirect', 'refused', 'unavailable', 'network' or 'unreadable'.
 *     status is the HTTP status, or undefined when there was no response.
 *     No message quotes a response or an exception text.
 *
 *   scrubber(env) -> (text) => text without the token, raw or as sent
 *
 *   getJson(deps, url, headers, what) -> Promise<object>
 *     One GET that must answer 200 with a JSON object. Throws JiraFailure.
 *
 *   postJson(deps, url, headers, payload, what) -> Promise<object>
 *     One POST of payload as JSON, with no retry, that must answer 2xx with a
 *     JSON object. Throws JiraFailure. 'refused' means that nothing was created
 *     (it includes 429, an assumption); after any other kind except 'redirect'
 *     the outcome is unknown.
 *
 *   credentials(env) -> { email, token }
 *     Throws T2prError 'credentials-missing', also for the setup placeholder.
 *
 *   readIssue(deps, { site, key, fieldIds, email, token }) -> Promise<{ cloudId, issue }>
 *     Throws JiraFailure, or T2prError 'key-mismatch' when Jira returns another
 *     key. issue.fields.issuetype.name is a string.
 *
 *   textValue(issue, key, id, label?) -> string or null
 *     null when Jira leaves the field out. Throws JiraFailure when the value is
 *     not text.
 *
 *   cloudIdFor(deps, site) -> Promise<cloudId>
 *     Reads https://<site>/_edge/tenant_info (no credentials).
 *
 *   authHeaders(email, token) -> headers for an authenticated request
 *
 *   liveCheckPath(projectKey) -> path below /ex/jira/<cloudId>
 *     The one request doctor makes with the token. Unverified against a real
 *     scoped token: see "Not yet verified" in docs/start-setup.md.
 *
 *   liveCheck(deps, config, email, token) -> Promise<{ outcome, detail }>
 *     outcome: ok, bad-credentials, no-permission, wrong-site,
 *     project-not-found, project-not-visible, query-rejected or
 *     could-not-check. Two requests at most, no retry, no redirect following. A response body is never returned.
 */

const { T2prError, PLACEHOLDER_TOKEN } = require('./config');

const TIMEOUT_MS = 30000;

class JiraFailure extends Error {
  constructor(kind, status, message) {
    super(message);
    this.name = 'JiraFailure';
    this.kind = kind;
    this.status = status;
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

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function credentials(env) {
  const names = ['T2PR_JIRA_EMAIL', 'T2PR_JIRA_TOKEN'];
  const missing = names.filter((name) => !String(env[name] || '').trim());
  if (missing.length > 0) {
    throw new T2prError('credentials-missing', `missing ${missing.join(' and ')}: set under env in .claude/settings.local.json`);
  }
  if (String(env.T2PR_JIRA_TOKEN).trim() === PLACEHOLDER_TOKEN) {
    throw new T2prError('credentials-missing', 'T2PR_JIRA_TOKEN is still the setup placeholder: replace it in .claude/settings.local.json and start a new session');
  }
  return { email: env.T2PR_JIRA_EMAIL, token: env.T2PR_JIRA_TOKEN };
}

const redirected = (status, what) =>
  new JiraFailure('redirect', status, `${what}: Jira answered with a redirect (HTTP ${status}), which is not followed`);
const unavailable = (status, what) =>
  new JiraFailure('unavailable', status, `${what}: Jira is unavailable or limiting requests (HTTP ${status})`);
const refused = (status, what) =>
  new JiraFailure('refused', status, `${what}: Jira refused the request or did not find it (HTTP ${status})`);
const unreadable = (status, what) => new JiraFailure('unreadable', status, `${what}: unreadable response (HTTP ${status})`);

// checkStatus(status) throws for a status that is not a success. No message
// quotes the response or an exception text, since either may echo the
// credentials.
async function sendJson(deps, url, options, what, checkStatus) {
  let response;
  try {
    response = await deps.request(url, { ...options, timeoutMs: TIMEOUT_MS });
  } catch (error) {
    if (error && error.code === 'ETIMEDOUT') {
      throw new JiraFailure('network', undefined, `${what}: the request timed out`);
    }
    const code = error && /^[A-Z][A-Z0-9_]*$/.test(error.code) ? ` (${error.code})` : '';
    throw new JiraFailure('network', undefined, `${what}: network error${code}`);
  }
  const { status, body } = response;
  checkStatus(status);
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Reported below.
  }
  if (!isObject(parsed)) throw unreadable(status, what);
  return parsed;
}

function getJson(deps, url, headers, what) {
  return sendJson(deps, url, { headers }, what, (status) => {
    if (status >= 300 && status < 400) throw redirected(status, what);
    if (status === 408 || status === 429 || status >= 500) throw unavailable(status, what);
    if (status >= 400) throw refused(status, what);
    if (status !== 200) throw unreadable(status, what);
  });
}

function postJson(deps, url, headers, payload, what) {
  const options = {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  };
  return sendJson(deps, url, options, what, (status) => {
    if (status >= 300 && status < 400) throw redirected(status, what);
    if (status === 408 || status >= 500) throw unavailable(status, what);
    // 429 too: a rate-limited request is assumed to create nothing.
    if (status >= 400) throw refused(status, what);
    if (status < 200) throw unreadable(status, what);
  });
}

async function cloudIdFor(deps, site) {
  // No credentials here: this request only finds the cloud id.
  const tenant = await getJson(
    deps,
    `https://${site}/_edge/tenant_info`,
    { Accept: 'application/json' },
    `reading the cloud id of ${site}`,
  );
  // It becomes part of the address that receives the token.
  if (typeof tenant.cloudId !== 'string' || !/^[A-Za-z0-9-]+$/.test(tenant.cloudId)) {
    throw new JiraFailure('unreadable', 200, `reading the cloud id of ${site}: unreadable response (no cloudId)`);
  }
  return tenant.cloudId;
}

const authHeaders = (email, token) => ({
  Accept: 'application/json',
  Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
});

async function readIssue(deps, { site, key, fieldIds, email, token }) {
  const cloudId = await cloudIdFor(deps, site);
  const what = `reading ${key} from ${site}`;
  const issue = await getJson(
    deps,
    `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/2/issue/${key}?fields=${fieldIds.join(',')}`,
    authHeaders(email, token),
    what,
  );
  // A moved issue answers to its old key with its new one.
  if (typeof issue.key === 'string' && issue.key.toUpperCase() !== key) {
    // Scrubbed before white space is collapsed, which could hide the token.
    const scrub = scrubber({ T2PR_JIRA_EMAIL: email, T2PR_JIRA_TOKEN: token });
    const returned = scrub(issue.key).replace(/[\p{Cc}\s]+/gu, ' ').trim();
    throw new T2prError('key-mismatch', `asked for ${key} but Jira returned ${returned}: the issue may have moved`);
  }
  const { fields } = issue;
  if (!isObject(fields) || !isObject(fields.issuetype) || typeof fields.issuetype.name !== 'string') {
    throw new JiraFailure('unreadable', 200, `${what}: unreadable response (no issue type)`);
  }
  return { cloudId, issue };
}

function textValue(issue, key, id, label = id) {
  const value = issue.fields[id];
  // Jira may leave out a field the issue does not have.
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new JiraFailure('unreadable', 200, `${key}: the field ${label} is not text`);
  return value;
}

// The key is quoted because JQL rejects a bare reserved word, such as ORDER.
function liveCheckPath(projectKey) {
  return `/rest/api/2/search/jql?jql=project=${encodeURIComponent(`"${projectKey}"`)}&maxResults=1&fields=key`;
}

const COULD_NOT_CHECK = 'could not check';

// True when a 400 body is the JQL error for a project that does not exist or
// that the account cannot browse. A 400 can have other causes.
function saysProjectUnknown(body, projectKey) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const messages = isObject(parsed) && Array.isArray(parsed.errorMessages) ? parsed.errorMessages : [];
  return messages.some((text) => String(text).includes(`value '${projectKey}' does not exist for the field 'project'`));
}

async function liveCheck(deps, config, email, token) {
  let cloudId;
  try {
    cloudId = await cloudIdFor(deps, config.jiraSite);
  } catch (error) {
    if (!(error instanceof JiraFailure)) throw error;
    if (error.status === 404 || error.kind === 'redirect') {
      return { outcome: 'wrong-site', detail: `jiraSite ${config.jiraSite} is wrong` };
    }
    return { outcome: 'could-not-check', detail: `${COULD_NOT_CHECK}: ${error.message}` };
  }
  // Kept here only to classify a 400: no message or result holds it.
  let body;
  const request = async (...args) => {
    const response = await deps.request(...args);
    body = response.body;
    return response;
  };
  try {
    await getJson(
      { request },
      `https://api.atlassian.com/ex/jira/${cloudId}${liveCheckPath(config.projectKey)}`,
      authHeaders(email, token),
      `checking access to project ${config.projectKey}`,
    );
    return { outcome: 'ok', detail: 'token authenticates' };
  } catch (error) {
    if (!(error instanceof JiraFailure)) throw error;
    if (error.kind === 'refused' && error.status === 401) {
      return { outcome: 'bad-credentials', detail: 'email or token is wrong' };
    }
    if (error.kind === 'refused' && error.status === 403) {
      return { outcome: 'no-permission', detail: 'not verified: scope or permission' };
    }
    if (error.kind === 'refused' && error.status === 400) {
      if (!saysProjectUnknown(body, config.projectKey)) {
        return { outcome: 'query-rejected', detail: 'not verified: Jira rejected the query (HTTP 400)' };
      }
      return {
        outcome: 'project-not-found',
        detail: `project ${config.projectKey} does not exist or is not visible to this account`,
      };
    }
    if (error.kind === 'refused' && error.status === 404) {
      return { outcome: 'project-not-visible', detail: 'not verified: project not visible or endpoint moved' };
    }
    return { outcome: 'could-not-check', detail: `${COULD_NOT_CHECK}: ${error.message}` };
  }
}

module.exports = {
  JiraFailure,
  scrubber,
  credentials,
  getJson,
  postJson,
  cloudIdFor,
  authHeaders,
  readIssue,
  textValue,
  liveCheckPath,
  liveCheck,
};
