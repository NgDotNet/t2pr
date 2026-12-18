'use strict';

/*
 * node scripts/preflight.js <KEY>
 * Spec: docs/designs/t2pr-start.md, "scripts/preflight.js". The checks are in
 * lib/checks.js (GATING), shared with doctor.js.
 *
 * Exit 0: every check passed; a summary of the settings is on stdout, with
 * featureTitleTemplate only when featureTypes is set.
 * Exit 2: every failure found is listed on stderr, followed by the checks that
 * could not run because an earlier one failed.
 * The Jira email and token are reported only as "set", "missing" or
 * "placeholder".
 */

const { realDeps, PLACEHOLDER_TOKEN } = require('./lib/config');
const { GATING, runChecksSync, makeContext } = require('./lib/checks');

const CREDENTIALS = ['T2PR_JIRA_EMAIL', 'T2PR_JIRA_TOKEN'];

// A command with line breaks is quoted, so that each setting stays on one line.
const printable = (text) => (/[\r\n]/.test(text) ? JSON.stringify(text) : text);

function run(argv, deps) {
  const ctx = makeContext(deps, { argv });
  const results = runChecksSync(GATING, ctx);

  const failures = [];
  const skipped = [];
  for (const result of results) {
    if (result.status === 'fail') failures.push(...result.failures.map((text) => text));
    // A failed root lookup also leaves the ignore rules unchecked.
    const unchecked = result.status === 'skipped' || (result.id === 'repo-root' && result.status === 'fail');
    if (unchecked && result.label) skipped.push(result.label);
  }

  const credentials = CREDENTIALS.map((name) => {
    const value = String(deps.env[name] || '').trim();
    const state = value === '' ? 'missing' : name === 'T2PR_JIRA_TOKEN' && value === PLACEHOLDER_TOKEN ? 'placeholder' : 'set';
    return `${name}: ${state}`;
  });

  const { config, key } = ctx;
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
      ...(config.featureTypes.length > 0 ? [`featureTitleTemplate: ${config.featureTitleTemplate}`] : []),
      ...credentials,
    ];
  } else {
    lines = [
      `preflight: failed (${failures.length})`,
      ...failures.map((text) => `- ${text}`),
      ...credentials,
      ...(skipped.length > 0 ? [`not checked: ${skipped.join(', ')}`] : []),
      'Run /t2pr:doctor for a full report.',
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
