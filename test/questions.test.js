'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const q = require('../scripts/lib/questions');
const { T2prError } = require('../scripts/lib/config');
const { fakeDeps } = require('./helpers');

const ROOT = 'C:/work/shop';
const LIMITS = { token: 'secret-token', root: ROOT };

const round = (state, texts = ['First?'], extra = {}) => ({
  state,
  time: '2026-12-18T00:00:00.000Z',
  ticketHash: 'hash-1',
  commentId: null,
  questions: texts.map((text, index) => ({ number: index + 1, text })),
  ...extra,
});
const saved = (...rounds) => ({ rounds });

// A main checkout without git: only `git worktree list` is needed.
function checkout(t, fsx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2pr-questions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deps = fakeDeps({ cwd: dir, exec: () => ({ code: 0, stdout: `worktree ${dir}\n`, stderr: '' }) });
  if (fsx) deps.fs = { ...fs, ...fsx };
  const file = path.join(dir, '.t2pr', 'runs', 'APP-1', 'questions.json');
  const write = (content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  return { dir, deps, file, write };
}

// ---------------------------------------------------------------- hash

test('the hash ignores CRLF, and a missing field equals null', () => {
  assert.match(q.ticketHash('a', 'b'), /^[0-9a-f]{64}$/);
  assert.equal(q.ticketHash('a\r\nb', 'c\r\n'), q.ticketHash('a\nb', 'c\n'));
  assert.equal(q.ticketHash('a', undefined), q.ticketHash('a', null));
  assert.notEqual(q.ticketHash('a', null), q.ticketHash('a', ''));
  assert.notEqual(q.ticketHash('a', null), q.ticketHash(null, 'a'));
  assert.notEqual(q.ticketHash('ab', 'c'), q.ticketHash('a', 'bc'));
  assert.notEqual(q.ticketHash('secret-token', null), q.ticketHash('[redacted]', null));
});

test('a bug hash takes description, steps and environment', () => {
  assert.match(q.ticketHash('a', 'steps', 'env'), /^[0-9a-f]{64}$/);
  assert.notEqual(q.ticketHash('a', 'steps', 'env'), q.ticketHash('a', 'steps', 'other'));
  assert.notEqual(q.ticketHash('a', null, null), q.ticketHash('a', null));
  assert.equal(q.ticketHash('a\r\n', undefined, 'e'), q.ticketHash('a\n', null, 'e'));
});

// ---------------------------------------------------------------- file

test('no file is null; a saved state is read back', (t) => {
  const { deps, file } = checkout(t);
  assert.equal(q.loadState(deps, 'APP-1'), null);
  const state = saved(round('posted', ['Größe?'], { commentId: '7' }));
  q.saveState(deps, 'APP-1', state);
  assert.deepEqual(q.loadState(deps, 'APP-1'), state);
  assert.equal(q.stateFile(deps, 'APP-1'), file);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['questions.json']);
});

test('a byte order mark and a state changed by hand are accepted', (t) => {
  const { deps, write } = checkout(t);
  for (const state of ['posted', 'refused']) {
    write(`\uFEFF${JSON.stringify(saved(round(state)))}`);
    assert.equal(q.loadState(deps, 'APP-1').rounds[0].state, state);
  }
});

test('an invalid file is an error that names it', (t) => {
  const { deps, write } = checkout(t);
  const good = round('posted');
  const bad = [
    '', '{ nope', 'null', '[]', '{}', { rounds: [] }, { rounds: {} }, saved(null), saved(good, 'x'),
    saved({ ...good, state: 'done' }), saved({ ...good, state: undefined }),
    saved({ ...good, time: '' }), saved({ ...good, ticketHash: 5 }),
    saved({ ...good, commentId: 5 }), saved({ ...good, commentId: undefined }),
    saved({ ...good, questions: [] }), saved({ ...good, questions: 'x' }), saved({ ...good, questions: [null] }),
    ...[0, -1, 1.5, '1', undefined].map((number) => saved({ ...good, questions: [{ number, text: 'a' }] })),
    ...['', ' ', 5].map((text) => saved({ ...good, questions: [{ number: 1, text }] })),
  ];
  for (const content of bad) {
    write(content);
    assert.throws(
      () => q.loadState(deps, 'APP-1'),
      (error) => error instanceof T2prError && error.code === 'state-invalid' && /questions\.json: \S/.test(error.message),
      JSON.stringify(content),
    );
  }
});

test('a file that cannot be opened is an error, not "no rounds"', (t) => {
  const { deps } = checkout(t, {
    readFileSync: () => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
  });
  assert.throws(() => q.loadState(deps, 'APP-1'), { code: 'state-invalid', message: /EACCES/ });
});

test('a failed write names a temporary file that could not be removed', (t) => {
  const fail = (code) => () => {
    throw Object.assign(new Error(`failed ${code}`), { code });
  };
  const { deps, file } = checkout(t, { renameSync: fail('EACCES'), unlinkSync: fail('EBUSY') });
  assert.throws(() => q.saveState(deps, 'APP-1', saved(round('posting'))), {
    message: /cannot write .*failed EACCES; a temporary file was left behind: .*questions\.json\.\d+\.tmp/,
  });
  assert.ok(!fs.existsSync(file));
});

// ---------------------------------------------------------------- rules

test('without a state, posting is allowed and numbering starts at 1', () => {
  assert.equal(q.postingProblem(null, 'x'), null);
  assert.deepEqual(q.countedRounds(null), []);
  assert.deepEqual(q.questionProblems(['A?'], null, LIMITS), { final: [], fixable: [] });
  assert.deepEqual(q.nextRound(null, ['A?', 'B?']), {
    round: 1,
    questions: [{ number: 1, text: 'A?' }, { number: 2, text: 'B?' }],
  });
});

test('each reason not to post, in order', () => {
  const unknown = /unknown/;
  const two = /2 rounds/;
  const same = /not changed/;
  const cases = [
    [[round('unknown')], 'new', unknown],
    [[round('posting')], 'new', unknown],
    [[round('unknown'), round('posted')], 'hash-1', unknown],
    [[round('posted'), round('posted')], 'new', two],
    [[round('posted'), round('posted')], 'hash-1', two],
    [[round('posted')], 'hash-1', same],
    [[round('posted'), round('refused', ['x'], { ticketHash: 'new' })], 'hash-1', same],
  ];
  for (const [rounds, hash, expected] of cases) assert.match(q.postingProblem(saved(...rounds), hash), expected);
  assert.equal(q.postingProblem(saved(round('posted')), 'new'), null);
  assert.equal(q.postingProblem(saved(round('refused')), 'hash-1'), null);
});

test('limits on the list are final', () => {
  const list = (n) => Array.from({ length: n }, (_, i) => `Question ${i}?`);
  assert.equal(q.questionProblems([], null, LIMITS).final.length, 1);
  assert.deepEqual(q.questionProblems(list(10), null, LIMITS), { final: [], fixable: [] });
  assert.equal(q.questionProblems(list(11), null, LIMITS).final.length, 1);
});

test('a repeat is final, except from a refused round', () => {
  const repeat = ['New?', ' WHO  may\tdelete? '];
  const asked = round('posted', ['Who may delete?']);
  assert.deepEqual(q.questionProblems(repeat, saved(asked), LIMITS), {
    final: ['question 2: it was already asked in an earlier round'],
    fixable: [],
  });
  assert.deepEqual(q.questionProblems(repeat, saved({ ...asked, state: 'refused' }), LIMITS), { final: [], fixable: [] });
});

test('problems of one question are fixable, give its position and do not quote it', () => {
  const bad = [
    '', '  ', 'x'.repeat(501), 'zebra secret-token', 'zebra\nnew line', 'zebra\rline', 'zebra {code}', 'zebra [~bob]',
    'zebra http://a.example', 'zebra ftp://a', 'zebra C:/work/shop/src/a.js', 'zebra c:\\Work\\shop',
  ];
  for (const text of bad) {
    const { final, fixable } = q.questionProblems(['Fine?', text], null, LIMITS);
    assert.deepEqual(final, [], text);
    assert.equal(fixable.length, 1, text);
    assert.match(fixable[0], /^question 2: [^\r\n]+$/);
    assert.ok(!fixable[0].includes('zebra') && !fixable[0].includes('secret-token'));
  }
  for (const text of ['x'.repeat(500), 'a } b', 'a [b] ~c', 'and/or', 'ratio 1:2']) {
    assert.deepEqual(q.questionProblems([text], null, LIMITS).fixable, [], text);
  }
  assert.deepEqual(q.questionProblems(['Same one?', 'same  ONE?'], null, LIMITS).fixable, [
    'question 2: it is the same as question 1',
  ]);
});

// ---------------------------------------------------------------- comment

test('round two continues the numbering of the counted rounds', () => {
  const state = saved(round('posted', ['A?', 'B?']), round('refused', ['C?', 'D?', 'E?']));
  assert.deepEqual(q.nextRound(state, ['F?']), { round: 2, questions: [{ number: 3, text: 'F?' }] });
  assert.equal(q.nextRound(saved(round('refused', ['A?', 'B?'])), ['F?']).questions[0].number, 1);
});

test('the comment text', () => {
  const text = q.commentText('APP-1', 2, [{ number: 3, text: 'Hidden or disabled?' }, { number: 4, text: 'Who?' }]);
  assert.equal(
    text,
    [
      'Questions before work on this ticket can continue (round 2 of 2).',
      '',
      'Please copy the block below into the ticket description and fill in each answer. Replies in comments are not read. When the answers are in the description, tell the person who posted this comment. They will run /t2pr:start APP-1 again. If you cannot edit the description, send them your answers instead.',
      '',
      'h3. Decisions',
      '3. Hidden or disabled?',
      'Answer:',
      '4. Who?',
      'Answer:',
    ].join('\n'),
  );
});

// ---------------------------------------------------------------- answers in the session

const answer = (number, question, extra = {}) => ({ question, answer: 'Yes', postedNumber: number, time: 't', ...extra });
const answers = (...list) => ({ version: 1, answers: list });

test('comparable is exported and settled needs number and text', () => {
  assert.equal(q.comparable('  Who  MAY\tdelete? '), 'who may delete?');
  const posted = round('posted', ['First?', 'Second?']);
  assert.equal(q.settled(posted, null), false);
  assert.equal(q.settled(posted, answers(answer(1, 'first?'))), false);
  assert.equal(q.settled(posted, answers(answer(1, ' FIRST? '), answer(2, 'Second?'))), true);
  assert.equal(q.settled(posted, answers(answer(1, 'First?'), answer(3, 'Second?'))), false);
  assert.equal(q.settled(posted, answers(answer(1, 'First?'), answer(null, 'Second?'))), false);
});

test('a settled round blocks nothing, but still counts toward the limit', () => {
  const settledBy = answers(answer(1, 'First?'));
  for (const state of ['posted', 'posting', 'unknown']) {
    assert.equal(q.postingProblem(saved(round(state)), 'hash-1', settledBy), null, state);
    assert.match(q.postingProblem(saved(round(state)), 'hash-1', null), state === 'posted' ? /ticket text has not changed/ : /unknown/);
  }
  const second = round('posted', ['Second?'], { questions: [{ number: 2, text: 'Second?' }] });
  assert.match(q.postingProblem(saved(round('posted'), second), 'new', answers(answer(1, 'First?'), answer(2, 'Second?'))), /2 rounds/);
});

test('a refused round followed by a posted round that reuses number 1', () => {
  const state = saved(round('refused', ['Old?']), round('posted', ['New?']));
  assert.deepEqual(q.nextRound(state, ['Next?']).questions, [{ number: 2, text: 'Next?' }]);
  // An answer to the refused question does not settle the posted one.
  assert.match(q.postingProblem(state, 'hash-1', answers(answer(1, 'Old?'))), /not changed/);
  assert.equal(q.postingProblem(state, 'hash-1', answers(answer(1, 'New?'))), null);
});
