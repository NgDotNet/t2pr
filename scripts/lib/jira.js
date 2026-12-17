'use strict';

/*
 * Jira transport shared by jira-fetch.js and doctor.js.
 * Spec: docs/designs/t2pr-setup-doctor.md, "Live Jira check".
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

// No message quotes the response or an exception text, since either may echo
// the credentials.
async function getJson(deps, url, headers, what) {
  let response;
  try {
    response = await deps.request(url, { headers, timeoutMs: TIMEOUT_MS });
  } catch (error) {
    if (error && error.code === 'ETIMEDOUT') {
      throw new JiraFailure('network', undefined, `${what}: the request timed out`);
    }
    const code = error && /^[A-Z][A-Z0-9_]*$/.test(error.code) ? ` (${error.code})` : '';
    throw new JiraFailure('network', undefined, `${what}: network error${code}`);
  }
  const { status, body } = response;
  if (status >= 300 && status < 400) {
    throw new JiraFailure('redirect', status, `${what}: Jira answered with a redirect (HTTP ${status}), which is not followed`);
  }
  if (status === 408 || status === 429 || status >= 500) {
    throw new JiraFailure('unavailable', status, `${what}: Jira is unavailable or limiting requests (HTTP ${status})`);
  }
  if (status >= 400) {
    throw new JiraFailure('refused', status, `${what}: Jira refused the request or did not find it (HTTP ${status})`);
  }
  let parsed;
  try {
    parsed = status === 200 ? JSON.parse(body) : undefined;
  } catch {
    // Reported below.
  }
  if (!isObject(parsed)) throw new JiraFailure('unreadable', status, `${what}: unreadable response (HTTP ${status})`);
  return parsed;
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
  getJson,
  cloudIdFor,
  authHeaders,
  liveCheckPath,
  liveCheck,
};
