'use strict';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { run } = require('../scripts/jira-questions');
const { ticketHash } = require('../scripts/lib/questions');
const { ENV, CLOUD_ID, createRepo, fakeDeps, fakeJira, jsonResponse, timeoutError } = require('./helpers');

const TOKEN = ENV.T2PR_JIRA_TOKEN;
const BASIC = Buffer.from(`${ENV.T2PR_JIRA_EMAIL}:${TOKEN}`).toString('base64');
const ECHO = `token=${TOKEN} Authorization: Basic ${BASIC}`;
const STATE = '.t2pr/runs/APP-12/questions.json';
const DRAFT = '.t2pr/runs/APP-12/questions-draft.json';
const ANSWERS = '.t2pr/runs/APP-12/answers.json';
const DESCRIPTION = 'Coupons can expire.';

const round = (state, texts = ['Old question?'], extra = {}) => ({
  state,
  time: '2026-12-18T00:00:00.000Z',
  ticketHash: 'old',
  commentId: null,
  questions: texts.map((text, index) => ({ number: index + 1, text })),
  ...extra,
});

describe('jira-questions', () => {
  let repo;
  before(() => {
    repo = createRepo({ config: { featureTypes: ['Story'], criteriaField: 'customfield_2', stepsField: 'customfield_1' } });
  });
  after(() => repo.cleanup());
  beforeEach(() => fs.rmSync(path.join(repo.dir, '.t2pr', 'runs'), { recursive: true, force: true }));

  const stateText = () => {
    const file = path.join(repo.dir, STATE);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  };
  const state = () => JSON.parse(stateText());
  const posts = (jira) => jira.calls.filter((call) => call.method === 'POST');

  // Runs the script and checks what must hold for every run.
  async function ask(options = {}) {
    const { questions = ['Hidden or disabled?'], rounds, issue = {}, jiraOptions, cwd = repo.dir, env, exec, fsx } = options;
    if (questions !== null) repo.write(DRAFT, typeof questions === 'string' ? questions : JSON.stringify(questions));
    if (rounds) repo.write(STATE, typeof rounds === 'string' ? rounds : JSON.stringify({ rounds }));
    const jira = fakeJira({ issues: { 'APP-12': { type: 'Story', description: DESCRIPTION, ...issue } }, ...jiraOptions });
    const deps = fakeDeps({ cwd, env, exec, request: jira });
    if (fsx) deps.fs = { ...fs, ...fsx };
    if (options.answers) repo.write(ANSWERS, typeof options.answers === 'string' ? options.answers : JSON.stringify(options.answers));
    const argv = options.argv || [
      '--key', 'app-12', '--questions-file', options.file || path.join(repo.dir, DRAFT), ...(options.preview ? ['--preview'] : []),
    ];
    const before = stateText();
    const code = await run(argv, deps);
    for (const text of [deps.out(), deps.err(), stateText() || '']) {
      assert.ok(!text.includes(TOKEN) && !text.includes(BASIC), `token in: ${text.slice(0, 300)}`);
    }
    if (options.preview && code === 0) {
      assert.equal(posts(jira).length, 0, 'no POST');
      assert.equal(stateText(), before, 'the state is unchanged');
    } else if ([0, 3, 12].includes(code)) {
      assert.equal(posts(jira).length, 1, 'exactly one POST');
    } else {
      assert.equal(posts(jira).length, 0, 'no POST');
      assert.equal(deps.out(), '');
      if (!options.savingFails) assert.equal(stateText(), before, 'the state is unchanged');
    }
    if (code !== 0) assert.match(deps.err(), /^([^\r\n]+\n)+$/);
    return { code, deps, jira, out: () => JSON.parse(deps.out()) };
  }

  test('exit 0: posts one comment and saves it', async () => {
    const result = await ask({ questions: ['Hidden or disabled?', 'Größe?'], issue: { customfield_2: 'c' } });
    assert.equal(result.code, 0, result.deps.err());
    const { file, ...rest } = result.out();
    assert.deepEqual(rest, { round: 1, commentId: '10001' });
    assert.equal(path.resolve(file), path.join(repo.dir, STATE));
    assert.ok(!result.deps.calls.some((call) => call.args[0] === 'fetch'));

    const [post] = posts(result.jira);
    assert.equal(post.url, `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/2/issue/APP-12/comment`);
    assert.equal(post.headers.Authorization, `Basic ${BASIC}`);
    assert.equal(post.headers['Content-Type'], 'application/json');
    assert.equal(post.timeoutMs, 30000);
    const { body, ...others } = JSON.parse(post.body);
    assert.deepEqual(others, {});
    assert.match(body, /round 1 of 2[^]*h3\. Decisions\n1\. Hidden or disabled\?\nAnswer:\n2\. Größe\?\nAnswer:$/);

    const [saved] = state().rounds;
    assert.equal(saved.state, 'posted');
    assert.equal(saved.commentId, '10001');
    assert.equal(saved.ticketHash, ticketHash(DESCRIPTION, 'c'));
    assert.ok(!Number.isNaN(Date.parse(saved.time)));
    assert.deepEqual(saved.questions, [{ number: 1, text: 'Hidden or disabled?' }, { number: 2, text: 'Größe?' }]);
  });

  test('works from a worktree, with a relative path and a byte order mark', async (t) => {
    repo.git('worktree', 'add', '-q', '-b', 'side', '.t2pr/worktrees/APP-12');
    t.after(() => repo.git('worktree', 'remove', '--force', '.t2pr/worktrees/APP-12'));
    const result = await ask({
      cwd: path.join(repo.dir, '.t2pr/worktrees/APP-12'),
      file: '../../runs/APP-12/questions-draft.json',
      questions: '\uFEFF["Hidden or disabled?"]',
    });
    assert.equal(result.code, 0, result.deps.err());
    assert.equal(state().rounds.length, 1);
  });

  test('the state is already "posting" when the request is sent', async () => {
    let during;
    const result = await ask({
      jiraOptions: {
        comment: () => {
          during = state();
          return jsonResponse(201, { id: '5' });
        },
      },
    });
    assert.equal(result.code, 0);
    assert.equal(during.rounds[0].state, 'posting');
    assert.equal(during.rounds[0].commentId, null);
  });

  test('exit 2: arguments, key, credentials, settings, origin and git', async (t) => {
    const file = path.join(repo.dir, DRAFT);
    for (const argv of [
      [], ['--key', 'APP-12'], ['--key', 'APP-12', '--questions-file'], ['--key', 'APP-12', '--key', 'APP-12'],
      ['--key', 'APP-12', '--questions-file', file, '--force', 'x'], ['--key', 'APP', '--questions-file', file],
    ]) {
      assert.equal((await ask({ argv })).code, 2, JSON.stringify(argv));
    }
    assert.equal((await ask({ env: { T2PR_JIRA_TOKEN: undefined } })).code, 2);
    assert.equal((await ask({ env: { T2PR_JIRA_TOKEN: 'REPLACE_WITH_YOUR_JIRA_API_TOKEN' } })).code, 2);
    const failing = (file_, args) => (args[0] === 'remote' ? { code: 1, stdout: '', stderr: ECHO } : undefined);
    assert.equal((await ask({ exec: failing })).code, 2);
    for (const config of [null, { gitHost: 'svn' }, { gitRemote: 'https://github.com/example/other.git' }]) {
      const other = createRepo({ config });
      t.after(other.cleanup);
      assert.equal((await ask({ cwd: other.dir })).code, 2, JSON.stringify(config));
    }
  });

  test('exit 4: another project, or Jira returns another key', async () => {
    const argv = ['--key', 'WEB-1', '--questions-file', path.join(repo.dir, DRAFT)];
    const other = await ask({ argv });
    assert.equal(other.code, 4);
    assert.equal(other.jira.calls.length, 0);
    const issue = jsonResponse(200, { key: 'WEB-9', fields: { issuetype: { name: 'Story' } } });
    assert.equal((await ask({ jiraOptions: { issue } })).code, 4);
  });

  test('exit 5: neither a bug nor a feature, also when features are off', async (t) => {
    assert.equal((await ask({ issue: { type: 'Task' } })).code, 5);
    const off = createRepo();
    t.after(off.cleanup);
    assert.equal((await ask({ cwd: off.dir })).code, 5);
  });

  test('a bug is accepted, and its hash covers description, steps and environment', async () => {
    const issue = { type: 'Bug', customfield_1: 'Open the cart', environment: 'prod', customfield_2: 'ignored' };
    const result = await ask({ issue });
    assert.equal(result.code, 0, result.deps.err());
    assert.equal(state().rounds[0].ticketHash, ticketHash(DESCRIPTION, 'Open the cart', 'prod'));
    assert.match(result.jira.calls.at(-2).url, /fields=issuetype,description,environment,customfield_1,customfield_2$/);
    const bad = await ask({ issue: { ...issue, customfield_1: { type: 'doc' } } });
    assert.equal(bad.code, 6);
    assert.match(bad.deps.err(), /steps \(customfield_1\)/);
  });

  test('--preview prints the comment of the real post, and sends and writes nothing', async () => {
    const preview = await ask({ preview: true, questions: ['Hidden or disabled?', 'Who?'] });
    assert.equal(preview.code, 0, preview.deps.err());
    const shown = preview.out();
    assert.deepEqual(Object.keys(shown), ['round', 'comment']);
    assert.equal(stateText(), null);
    const real = await ask({ questions: ['Hidden or disabled?', 'Who?'] });
    assert.equal(real.code, 0);
    assert.equal(shown.comment, JSON.parse(posts(real.jira)[0].body).body);
    assert.match(shown.comment, /^Questions before work on this ticket can continue \(round 1 of 2\)/);
  });

  test('--preview fails like a real post, and is accepted in any position once', async () => {
    assert.equal((await ask({ preview: true, questions: ['See http://a.example?'] })).code, 8);
    const blocked = await ask({ preview: true, rounds: [round('unknown')] });
    assert.equal(blocked.code, 10);
    fs.rmSync(path.join(repo.dir, STATE));
    const file = path.join(repo.dir, DRAFT);
    const first = await ask({ argv: ['--preview', '--key', 'APP-12', '--questions-file', file], preview: true });
    assert.equal(first.code, 0, first.deps.err());
    assert.equal((await ask({ argv: ['--key', 'APP-12', '--preview', '--questions-file', file], preview: true })).code, 0);
    assert.equal((await ask({ argv: ['--key', 'APP-12', '--questions-file', file, '--preview', '--preview'] })).code, 2);
  });

  test('a second round after answers in the session, even with the ticket text unchanged', async () => {
    const hash = ticketHash(DESCRIPTION, null);
    const rounds = [round('unknown', ['Old question?'], { ticketHash: hash })];
    assert.equal((await ask({ rounds })).code, 10);
    const answers = { version: 1, answers: [{ question: 'old  QUESTION?', answer: 'No', postedNumber: 1, time: 't' }] };
    const result = await ask({ rounds, answers });
    assert.equal(result.code, 0, result.deps.err());
    assert.equal(result.out().round, 2);
    assert.deepEqual(state().rounds[1].questions, [{ number: 2, text: 'Hidden or disabled?' }]);
  });

  test('exit 7: the answers file cannot be read', async () => {
    const result = await ask({ answers: '{ nope' });
    assert.equal(result.code, 7);
    assert.match(result.deps.err(), /answers\.json: not valid JSON/);
  });

  test('exit 6: the ticket cannot be read', async () => {
    for (const issue of [jsonResponse(403, {}), jsonResponse(500, {}), timeoutError(), jsonResponse(200, {})]) {
      assert.equal((await ask({ jiraOptions: { issue } })).code, 6);
    }
    for (const name of ['description', 'customfield_2']) {
      const result = await ask({ issue: { [name]: { type: 'doc' } } });
      assert.equal(result.code, 6);
      assert.match(result.deps.err(), new RegExp(name));
    }
  });

  test('exit 6: an unexpected error before sending, not printed', async () => {
    const result = await ask({
      exec: () => {
        throw new Error(ECHO);
      },
    });
    assert.equal(result.code, 6);
    assert.equal(result.deps.err(), 'unexpected error\n');
  });

  test('exit 7: the state file cannot be read, and is not overwritten', async () => {
    assert.equal((await ask({ rounds: '{ nope' })).code, 7);
    assert.equal(stateText(), '{ nope');
  });

  test('exit 8 for fixable problems only, one reason per line', async () => {
    const fixable = await ask({ questions: ['See http://a.example?', 'Fine?', ' '] });
    assert.equal(fixable.code, 8);
    assert.equal(fixable.deps.err().trim().split('\n').length, 2);
    const own = await ask({ questions: [`Is ${TOKEN} right?`] });
    assert.equal(own.code, 8);
    assert.equal((await ask({ questions: [`In ${repo.dir} too?`] })).code, 8);
    const both = await ask({ questions: ['Old question?', ' '], rounds: [round('posted')] });
    assert.equal(both.code, 10);
    assert.equal(both.deps.err().trim().split('\n').length, 2);
  });

  test('exit 10: posting rules', async () => {
    const hash = ticketHash(DESCRIPTION, null);
    for (const rounds of [
      [round('posted'), round('posted')],
      [round('unknown')],
      [round('posting')],
      [round('posted', ['Old question?'], { ticketHash: hash })],
    ]) {
      assert.equal((await ask({ rounds })).code, 10, JSON.stringify(rounds));
    }
  });

  test('exit 10: an unusable questions file', async () => {
    const tooLarge = JSON.stringify(['x'.repeat(64 * 1024)]);
    for (const questions of ['{ nope', '{}', '"a"', '[1]', '["a", null]', '[]', tooLarge]) {
      assert.equal((await ask({ questions })).code, 10, questions.slice(0, 20));
    }
    assert.equal((await ask({ file: 'no-such-file.json' })).code, 10);
    assert.equal((await ask({ file: repo.dir })).code, 10);
  });

  test('exit 10: the state cannot be saved before sending', async () => {
    const result = await ask({
      savingFails: true,
      fsx: {
        renameSync: () => {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        },
      },
    });
    assert.equal(result.code, 10);
    assert.match(result.deps.err(), /cannot write .*denied/);
    assert.equal(stateText(), null);
  });

  test('exit 3: a refusal saves "refused" and returns the comment', async () => {
    const answers = [403, 404, 429].map((status) => jsonResponse(status, { errorMessages: [ECHO] }));
    answers.push({ status: 302, headers: { location: 'https://evil.example/' }, body: ECHO });
    for (const comment of answers) {
      fs.rmSync(path.join(repo.dir, STATE), { force: true });
      const result = await ask({ jiraOptions: { comment } });
      assert.equal(result.code, 3, String(comment.status));
      assert.match(result.deps.err(), new RegExp(`HTTP ${comment.status}`));
      assert.equal(state().rounds[0].state, 'refused');
      const out = result.out();
      assert.deepEqual(Object.keys(out), ['round', 'comment', 'file']);
      assert.equal(out.round, 1);
      assert.equal(out.comment, JSON.parse(posts(result.jira)[0].body).body);
    }
  });

  test('exit 12: no clear answer saves "unknown"', async () => {
    const answers = [
      jsonResponse(408, {}),
      jsonResponse(500, { errorMessages: [ECHO] }),
      timeoutError(),
      Object.assign(new Error(ECHO), { code: 'ECONNRESET' }),
      jsonResponse(201, {}),
      jsonResponse(201, { id: 5 }),
      jsonResponse(201, { id: '' }),
      { status: 201, headers: {}, body: '<html>' },
      { status: 204, headers: {}, body: '' },
    ];
    for (const comment of answers) {
      fs.rmSync(path.join(repo.dir, STATE), { force: true });
      const result = await ask({ jiraOptions: { comment } });
      const name = `${comment.status || comment.message}`;
      assert.equal(result.code, 12, name);
      assert.equal(state().rounds[0].state, 'unknown', name);
      assert.match(result.out().comment, /Hidden or disabled/);
    }
  });

  test('exit 12: a result that cannot be saved leaves "posting"', async () => {
    for (const comment of [jsonResponse(201, { id: '77' }), jsonResponse(403, {}), jsonResponse(500, {})]) {
      fs.rmSync(path.join(repo.dir, STATE), { force: true });
      let renames = 0;
      const result = await ask({
        jiraOptions: { comment },
        fsx: {
          renameSync: (from, to) => {
            renames += 1;
            if (renames > 1) throw Object.assign(new Error('denied'), { code: 'EACCES' });
            return fs.renameSync(from, to);
          },
        },
      });
      assert.equal(result.code, 12, String(comment.status));
      assert.equal(state().rounds[0].state, 'posting');
      assert.match(result.deps.err(), /could not be saved/);
      if (comment.status === 201) assert.match(result.deps.err(), /posted with id 77/);
    }
  });

  test('exit 12: an unexpected error after sending started', async () => {
    let posted = false;
    const result = await ask({
      jiraOptions: {
        comment: () => {
          posted = true;
          return jsonResponse(201, { id: '5' });
        },
      },
      exec: () => {
        if (posted) throw new Error(ECHO);
        return undefined;
      },
    });
    assert.equal(result.code, 12);
    assert.equal(state().rounds[0].state, 'posting');
  });

  test('a refused round is replaced, and its questions may be asked again', async () => {
    const result = await ask({ questions: ['Old question?'], rounds: [round('refused')] });
    assert.equal(result.code, 0, result.deps.err());
    assert.equal(result.out().round, 1);
    assert.deepEqual(state().rounds.map((r) => r.state), ['posted']);
  });

  test('round two keeps round one and continues the numbering', async () => {
    const first = round('posted', ['A?', 'B?']);
    const result = await ask({ rounds: [first, round('refused', ['C?'])] });
    assert.equal(result.code, 0, result.deps.err());
    assert.equal(result.out().round, 2);
    assert.deepEqual(state().rounds[0], first);
    assert.deepEqual(state().rounds[1].questions, [{ number: 3, text: 'Hidden or disabled?' }]);
    assert.equal(state().rounds.length, 2);
    assert.equal((await ask({ questions: ['Third?'], issue: { description: 'changed' } })).code, 10);
  });
});

test('the command line sets the exit code', () => {
  const script = path.join(__dirname, '..', 'scripts', 'jira-questions.js');
  const result = childProcess.spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^usage: jira-questions\.js/);
});
