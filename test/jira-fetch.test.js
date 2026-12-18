'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { run } = require('../scripts/jira-fetch');
const { ticketHash } = require('../scripts/lib/questions');
const {
  ENV,
  SITE,
  CLOUD_ID,
  createRepo,
  fakeDeps,
  fakeJira,
  jsonResponse,
  timeoutError,
} = require('./helpers');

const TOKEN = ENV.T2PR_JIRA_TOKEN;
const BASIC = Buffer.from(`${ENV.T2PR_JIRA_EMAIL}:${TOKEN}`).toString('base64');
const ECHO = `token=${TOKEN} Authorization: Basic ${BASIC}`;

function assertNoToken(deps) {
  for (const text of [deps.out(), deps.err()]) {
    assert.ok(!text.includes(TOKEN), `raw token in output: ${text.slice(0, 300)}`);
    assert.ok(!text.includes(BASIC), `encoded token in output: ${text.slice(0, 300)}`);
  }
}

describe('jira-fetch', () => {
  let repo;
  let stepsRepo;
  let featureRepo;

  before(() => {
    repo = createRepo();
    stepsRepo = createRepo({ config: { stepsField: 'customfield_1', bugTypes: ['Defect'] } });
    featureRepo = createRepo({ config: { featureTypes: ['Story'], criteriaField: 'customfield_2' } });
  });
  after(() => {
    repo.cleanup();
    stepsRepo.cleanup();
    featureRepo.cleanup();
  });

  // Runs the script and checks what must hold for every run.
  async function fetch({ argv = ['APP-12'], jira, issue = {}, env, exec, cwd } = {}) {
    const request = jira || fakeJira({ issues: { 'APP-12': issue } });
    const deps = fakeDeps({ cwd: cwd || repo.dir, env, exec, request });
    const code = await run(argv, deps);
    assertNoToken(deps);
    if (code === 0) {
      assert.equal(deps.err(), '');
    } else {
      assert.equal(deps.out(), '');
      assert.match(deps.err(), /^[^\r\n]+\n$/, 'one line on stderr');
    }
    return { code, deps, request, json: () => JSON.parse(deps.out()) };
  }

  test('prints the ticket and sends credentials only to api.atlassian.com', async () => {
    const result = await fetch({ argv: [' app-12 '], issue: { environment: 'prod' } });
    assert.equal(result.code, 0);
    assert.deepEqual(result.json(), {
      key: 'APP-12',
      site: SITE,
      account: ENV.T2PR_JIRA_EMAIL,
      type: 'Bug',
      kind: 'bug',
      summary: 'Total is wrong',
      description: 'Adding two items shows the price of one. It should show the sum.',
      environment: 'prod',
      steps: null,
      ticketHash: ticketHash('Adding two items shows the price of one. It should show the sum.', null, 'prod'),
      questions: null,
      truncated: [],
    });
    const [tenant, issue] = result.request.calls;
    assert.equal(result.request.calls.length, 2);
    assert.equal(tenant.url, `https://${SITE}/_edge/tenant_info`);
    assert.ok(!Object.keys(tenant.headers).some((name) => name.toLowerCase() === 'authorization'));
    assert.equal(
      issue.url,
      `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/2/issue/APP-12` +
        '?fields=issuetype,summary,description,environment',
    );
    assert.equal(issue.headers.Authorization, `Basic ${BASIC}`);
    assert.deepEqual([tenant.timeoutMs, issue.timeoutMs], [30000, 30000]);
  });

  test('reads the steps field and uses the configured bug types', async () => {
    const result = await fetch({
      cwd: stepsRepo.dir,
      issue: { type: 'defect', description: null, customfield_1: 'Add two items' },
    });
    assert.equal(result.code, 0);
    assert.equal(result.json().steps, 'Add two items');
    assert.equal(result.json().description, null);
    assert.match(result.request.calls[1].url, /environment,customfield_1$/);
  });

  test('a field Jira leaves out is null', async () => {
    const result = await fetch({ cwd: stepsRepo.dir, issue: { type: 'Defect' } });
    assert.equal(result.code, 0);
    assert.equal(result.json().steps, null);
  });

  test('exit 2: invalid key, before anything runs', async () => {
    const bad = [
      [],
      [''],
      ['APP'],
      ['APP-12', 'APP-13'],
      ['APP-12,APP-13'],
      [`https://${SITE}/browse/APP-12`],
      ['APP-12?fields=comment'],
      [TOKEN],
    ];
    for (const argv of bad) {
      const result = await fetch({ argv });
      assert.equal(result.code, 2, JSON.stringify(argv));
      assert.equal(result.deps.calls.length, 0);
      assert.equal(result.request.calls.length, 0);
    }
  });

  test('exit 2: missing credentials', async () => {
    for (const name of ['T2PR_JIRA_EMAIL', 'T2PR_JIRA_TOKEN']) {
      for (const value of [undefined, '', '  ']) {
        const result = await fetch({ env: { [name]: value } });
        assert.equal(result.code, 2);
        assert.match(result.deps.err(), new RegExp(name));
        assert.equal(result.request.calls.length, 0);
      }
    }
  });

  test('exit 2: configuration missing or invalid', async (t) => {
    for (const config of [null, '{ not json', { jiraSite: 'jira.example.com' }]) {
      const other = createRepo({ config });
      t.after(other.cleanup);
      const result = await fetch({ cwd: other.dir });
      assert.equal(result.code, 2, JSON.stringify(config));
      assert.equal(result.request.calls.length, 0);
    }
  });

  test('exit 2: origin is not the configured remote', async (t) => {
    const other = createRepo({ config: { gitRemote: 'https://github.com/example/other.git' } });
    t.after(other.cleanup);
    const result = await fetch({ cwd: other.dir });
    assert.equal(result.code, 2);
    assert.match(result.deps.err(), /origin/);
    assert.equal(result.request.calls.length, 0);
  });

  test('exit 2: a failing git command that echoes the token', async () => {
    const result = await fetch({
      exec: (file, args) => (args[0] === 'fetch' ? { code: 1, stdout: '', stderr: `bad\n${ECHO}` } : undefined),
    });
    assert.equal(result.code, 2);
    assert.match(result.deps.err(), /\[redacted\]/);
  });

  test('exit 3: Jira refuses or does not find the issue', async () => {
    for (const status of [400, 401, 403, 404]) {
      for (const part of ['tenant', 'issue']) {
        const jira = fakeJira({ [part]: jsonResponse(status, { errorMessages: [ECHO] }) });
        const result = await fetch({ jira });
        assert.equal(result.code, 3, `${part} ${status}`);
        assert.match(result.deps.err(), new RegExp(`HTTP ${status}`));
      }
    }
    const missing = await fetch({ jira: fakeJira() });
    assert.equal(missing.code, 3);
    const refused = await fetch({ env: { T2PR_JIRA_TOKEN: 'wrong' } });
    assert.equal(refused.code, 3);
  });

  test('exit 3: a redirect is refused and not followed', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      for (const [part, expectedCalls] of [['tenant', 1], ['issue', 2]]) {
        const jira = fakeJira({
          [part]: { status, headers: { location: `https://evil.example/?${ECHO}` }, body: ECHO },
        });
        const result = await fetch({ jira });
        assert.equal(result.code, 3, `${part} ${status}`);
        assert.match(result.deps.err(), /redirect/);
        assert.equal(jira.calls.length, expectedCalls);
      }
    }
  });

  test('exit 4: key of another project, with no request to Jira', async () => {
    const result = await fetch({ argv: ['OTHER-12'] });
    assert.equal(result.code, 4);
    assert.equal(result.request.calls.length, 0);
  });

  test('exit 4: Jira returns another key, as for a moved issue', async () => {
    const answer = (key) =>
      fakeJira({ issue: jsonResponse(200, { key, fields: { issuetype: { name: 'Bug' } } }) });
    for (const key of ['OTHER-5', 'APP-13']) {
      const result = await fetch({ jira: answer(key) });
      assert.equal(result.code, 4, key);
      assert.ok(result.deps.err().includes('APP-12') && result.deps.err().includes(key));
    }
    const echoed = await fetch({ jira: answer(`X\n${ECHO}`) });
    assert.equal(echoed.code, 4);
    const lowerCase = await fetch({ jira: answer('app-12') });
    assert.equal(lowerCase.code, 0);
  });

  test('exit 5: not a bug, naming the type', async () => {
    const result = await fetch({ issue: { type: 'Story', description: { type: 'doc' } } });
    assert.equal(result.code, 5);
    assert.match(result.deps.err(), /"Story"/);
  });

  test('exit 5: a type name with line breaks and the token', async () => {
    const result = await fetch({ issue: { type: `Story\n${ECHO}` } });
    assert.equal(result.code, 5);
    assert.match(result.deps.err(), /Story token=\[redacted\]/);
  });

  test('exit 6: network error, timeout, 429 and 5xx', async () => {
    const reset = Object.assign(new Error(ECHO), { code: 'ECONNRESET' });
    const oddCode = Object.assign(new Error(ECHO), { code: ECHO });
    const answers = [
      reset,
      oddCode,
      new Error(ECHO),
      timeoutError(),
      jsonResponse(408, { errorMessages: [ECHO] }),
      jsonResponse(429, { errorMessages: [ECHO] }),
      jsonResponse(500, { errorMessages: [ECHO] }),
      { status: 503, headers: {}, body: ECHO },
    ];
    for (const answer of answers) {
      for (const part of ['tenant', 'issue']) {
        const result = await fetch({ jira: fakeJira({ [part]: answer }) });
        assert.equal(result.code, 6, `${part} ${answer.status || answer.message}`);
      }
    }
  });

  test('exit 6: unreadable tenant answer, with no credentials sent', async () => {
    const bodies = [ECHO, 'null', '[]', '{}', '{"cloudId":7}', '{"cloudId":"../../x?"}'];
    for (const body of bodies) {
      const jira = fakeJira({ tenant: { status: 200, headers: {}, body } });
      const result = await fetch({ jira });
      assert.equal(result.code, 6, body);
      assert.equal(jira.calls.length, 1);
    }
  });

  test('exit 6: unreadable issue answer', async () => {
    const answers = [
      { status: 200, headers: {}, body: `<html>${ECHO}` },
      { status: 204, headers: {}, body: '' },
      jsonResponse(200, null),
      jsonResponse(200, {}),
      jsonResponse(200, { fields: [] }),
      jsonResponse(200, { fields: { summary: 'x' } }),
      jsonResponse(200, { fields: { issuetype: { name: 3 } } }),
    ];
    for (const issue of answers) {
      const result = await fetch({ jira: fakeJira({ issue }) });
      assert.equal(result.code, 6, issue.body);
    }
  });

  test('exit 6: a field that is not a string or null is named', async () => {
    for (const name of ['summary', 'description', 'environment', 'customfield_1']) {
      for (const value of [{ type: 'doc', text: ECHO }, [ECHO], 5, false]) {
        const result = await fetch({ cwd: stepsRepo.dir, issue: { type: 'Defect', [name]: value } });
        assert.equal(result.code, 6, `${name} ${JSON.stringify(value)}`);
        assert.ok(result.deps.err().includes(name));
      }
    }
  });

  test('cuts each field over 30,000 characters and names it', async () => {
    const long = 'a'.repeat(30001);
    const result = await fetch({
      cwd: stepsRepo.dir,
      issue: { type: 'Defect', summary: 'b'.repeat(30000), description: long, environment: long, customfield_1: long },
    });
    assert.equal(result.code, 0);
    const ticket = result.json();
    assert.deepEqual(ticket.truncated, ['description', 'environment', 'steps']);
    assert.equal(ticket.summary.length, 30000);
    for (const name of ticket.truncated) assert.equal(ticket[name].length, 30000);
  });

  test('truncation keeps surrogate pairs whole and leaves no part of the token', async () => {
    const result = await fetch({
      issue: {
        summary: `${'a'.repeat(29999)}\u{1F600}`,
        description: `${'a'.repeat(29995)}${TOKEN}`,
        environment: `${'a'.repeat(29990)}${BASIC}`,
      },
    });
    assert.equal(result.code, 0);
    const ticket = result.json();
    assert.equal(ticket.summary, 'a'.repeat(29999));
    assert.ok(!ticket.description.includes(TOKEN.slice(0, 5)));
    assert.ok(!ticket.environment.includes(BASIC.slice(0, 10)));
  });

  test('a ticket that contains the token is printed without it', async () => {
    const result = await fetch({
      cwd: stepsRepo.dir,
      issue: { type: 'Defect', summary: ECHO, description: ECHO, environment: ECHO, customfield_1: ECHO },
    });
    assert.equal(result.code, 0);
    assert.equal(result.json().steps, 'token=[redacted] Authorization: Basic [redacted]');
  });

  test('an unexpected exception is exit 6 and its message is not printed', async () => {
    const result = await fetch({
      exec: () => {
        throw new Error(ECHO);
      },
    });
    assert.equal(result.code, 6);
  });

  const stateName = '.t2pr/runs/APP-12/questions.json';
  const answersName = '.t2pr/runs/APP-12/answers.json';
  const round = (state, numbers = [1], hash = 'old') => ({
    state,
    time: '2026-12-18T00:00:00.000Z',
    ticketHash: hash,
    commentId: null,
    questions: numbers.map((number) => ({ number, text: `Question ${number}?` })),
  });
  // Reads a story from featureRepo with the given rounds saved.
  async function fetchStory(t, rounds, issue = {}) {
    t.after(() => fs.rmSync(path.join(featureRepo.dir, stateName), { force: true }));
    if (rounds) featureRepo.write(stateName, typeof rounds === 'string' ? rounds : JSON.stringify({ rounds }));
    return fetch({ cwd: featureRepo.dir, issue: { type: 'story', ...issue } });
  }

  test('a feature gets kind, criteria and questions', async (t) => {
    const result = await fetchStory(t, null, { customfield_2: 'The total is shown' });
    assert.equal(result.code, 0);
    const ticket = result.json();
    assert.equal(ticket.kind, 'feature');
    assert.equal(ticket.criteria, 'The total is shown');
    assert.equal(ticket.questions, null);
    assert.match(result.request.calls[1].url, /environment,customfield_2$/);

    const without = createRepo({ config: { featureTypes: ['Story'] } });
    t.after(without.cleanup);
    const plain = await fetch({ cwd: without.dir, issue: { type: 'Story', customfield_2: 'x' } });
    assert.equal(plain.code, 0);
    assert.equal(plain.json().criteria, null);
    assert.match(plain.request.calls[1].url, /environment$/);
  });

  test('criteria is cut, named and checked like the other fields', async (t) => {
    const long = await fetchStory(t, null, { customfield_2: 'c'.repeat(30001) });
    assert.deepEqual(long.json().truncated, ['criteria']);
    assert.equal(long.json().criteria.length, 30000);
    const bad = await fetchStory(t, null, { customfield_2: { type: 'doc' } });
    assert.equal(bad.code, 6);
    assert.match(bad.deps.err(), /criteria \(customfield_2\) is not text/);
  });

  test('exit 5 names both kinds when features are on, and names featureTypes when they are off', async (t) => {
    const on = await fetchStory(t, null, { type: 'Task' });
    assert.equal(on.code, 5);
    assert.equal(on.deps.err(), 'APP-12 has type "Task", which is neither a bug nor a feature: not supported\n');
    const off = await fetch({ issue: { type: 'Story' } });
    assert.equal(
      off.deps.err(),
      'APP-12 has type "Story", which is not a bug. If it is a feature, add its type to featureTypes in .t2pr.json and run again\n',
    );
  });

  test('questions reports each saved state', async (t) => {
    for (const [state, shown, counted, canPost] of [
      ['posted', 'posted', 1, true],
      ['refused', 'refused', 0, true],
      ['unknown', 'unknown', 1, false],
      ['posting', 'unknown', 1, false],
    ]) {
      const { questions } = (await fetchStory(t, [round(state, [1, 2])])).json();
      assert.equal(path.resolve(questions.file), path.join(featureRepo.dir, stateName));
      assert.equal(questions.countedRounds, counted, state);
      assert.equal(questions.canPost, canPost, state);
      assert.equal(questions.reason === null, canPost, state);
      assert.deepEqual(questions.asked, [
        { number: 1, text: 'Question 1?', state: shown },
        { number: 2, text: 'Question 2?', state: shown },
      ]);
    }
  });

  test('a refused round after a posted one', async (t) => {
    const { questions } = (await fetchStory(t, [round('posted', [1]), round('refused', [2])])).json();
    assert.equal(questions.countedRounds, 1);
    assert.equal(questions.canPost, true);
    assert.deepEqual(questions.asked.map((q) => [q.number, q.state]), [[1, 'posted'], [2, 'refused']]);
  });

  test('an unchanged ticket cannot get another round', async (t) => {
    const hash = ticketHash('text', 'criteria');
    const issue = { description: 'text', customfield_2: 'criteria' };
    const same = (await fetchStory(t, [round('posted', [1], hash)], issue)).json().questions;
    assert.equal(same.canPost, false);
    assert.match(same.reason, /not changed/);
    const changed = (await fetchStory(t, [round('posted', [1], hash)], { ...issue, customfield_2: 'new' })).json();
    assert.equal(changed.questions.canPost, true);
  });

  test('exit 7: the saved questions cannot be read, for a bug too', async (t) => {
    const result = await fetchStory(t, '{ nope');
    assert.equal(result.code, 7);
    assert.match(result.deps.err(), /questions\.json: not valid JSON/);
    const bug = await fetchStory(t, '{ nope', { type: 'Bug', customfield_2: { type: 'doc' } });
    assert.equal(bug.code, 7);
  });

  test('a bug gets the ticket hash and its questions, without criteria', async (t) => {
    const bug = await fetchStory(t, [round('posted', [1])], { type: 'Bug', environment: 'prod', customfield_2: { type: 'doc' } });
    assert.equal(bug.code, 0);
    const ticket = bug.json();
    assert.equal(ticket.kind, 'bug');
    assert.ok(!('criteria' in ticket));
    assert.equal(ticket.ticketHash, ticketHash('Adding two items shows the price of one. It should show the sum.', null, 'prod'));
    assert.deepEqual(ticket.questions.asked, [{ number: 1, text: 'Question 1?', state: 'posted' }]);
  });

  test('saved answers settle a round', async (t) => {
    t.after(() => fs.rmSync(path.join(featureRepo.dir, answersName), { force: true }));
    featureRepo.write(answersName, JSON.stringify({ version: 1, answers: [{ question: 'Question 1?', answer: 'No', postedNumber: 1, time: 't' }] }));
    const { questions } = (await fetchStory(t, [round('unknown', [1])])).json();
    assert.equal(questions.canPost, true);
  });

  test('exit 7: an unreadable answers file, also without a question file', async (t) => {
    t.after(() => fs.rmSync(path.join(featureRepo.dir, answersName), { force: true }));
    featureRepo.write(answersName, '{ nope');
    const result = await fetchStory(t, null);
    assert.equal(result.code, 7);
    assert.match(result.deps.err(), /answers\.json: not valid JSON/);
  });

  test('the command line sets the exit code', () => {
    const script = path.join(__dirname, '..', 'scripts', 'jira-fetch.js');
    const result = childProcess.spawnSync(process.execPath, [script, 'not-a-key'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /not an issue key/);
  });
});

test('a placeholder token exits 2 and sends no request', async (t) => {
  const own = createRepo();
  t.after(own.cleanup);
  const request = fakeJira({ issues: { 'APP-12': {} } });
  const deps = fakeDeps({ cwd: own.dir, request, env: { T2PR_JIRA_TOKEN: 'REPLACE_WITH_YOUR_JIRA_API_TOKEN' } });

  assert.equal(await run(['APP-12'], deps), 2);
  assert.match(deps.err(), /placeholder/);
  assert.equal(request.calls.length, 0);
});
