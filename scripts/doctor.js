'use strict';

/*
 * node scripts/doctor.js [--no-network]
 * Spec: docs/designs/t2pr-setup-doctor.md. Read-only: it changes nothing and
 * does not run setupCommand or testCommand.
 *
 * Prints one line per check, [ok|fail|warn|skipped] <id>: <detail>, with a
 * "fix:" line under each failure and warning, then a verdict.
 * Exit 0 no failures, 2 at least one failure, 3 no failures but at least one
 * check could not be made (network, 429, 5xx).
 * --no-network skips the GitHub and Jira checks.
 */

const { realDeps, redact } = require('./lib/config');
const { ALL, runChecks, makeContext } = require('./lib/checks');

const SECRET_NAMES = ['T2PR_JIRA_EMAIL', 'T2PR_JIRA_TOKEN'];

async function run(argv, deps) {
  const network = !argv.includes('--no-network');
  const ctx = makeContext(deps, { argv: undefined, fetch: false, network });
  const results = await runChecks(ALL, ctx);

  const failed = results.filter((r) => r.status === 'fail');
  const couldNot = results.some((r) => r.couldNotCheck);
  const warned = results.filter((r) => r.status === 'warn');

  const lines = [
    'doctor: read-only. It changes nothing and does not run setupCommand or testCommand.',
    `${results.length} checks: ${failed.length} failed, ${warned.length} warnings`,
  ];
  for (const r of results) {
    lines.push(`[${r.status}] ${r.id}: ${r.detail}`);
    if ((r.status === 'fail' || r.status === 'warn' || r.fix) && r.fix) lines.push(`  fix: ${r.fix}`);
  }
  if (failed.length > 0) lines.push(`${failed.length} problem(s)`);
  else if (couldNot) lines.push('Could not complete every check: try again later');
  else lines.push('Setup looks ready for /t2pr:start');

  // A last guard: a message could repeat a credential, or hold one in an
  // address. The exact values go first, while they are still whole.
  let text = `${lines.join('\n')}\n`;
  for (const name of SECRET_NAMES) {
    const value = String(deps.env[name] || '').trim();
    if (value !== '') text = text.split(value).join('***');
  }
  deps.stdout(redact(text));
  return failed.length > 0 ? 2 : couldNot ? 3 : 0;
}

module.exports = { run };

if (require.main === module) {
  run(process.argv.slice(2), realDeps()).then((code) => {
    process.exitCode = code;
  });
}
