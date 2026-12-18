'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const path = require('node:path');

const { run } = require('../scripts/check-paths');
const { createRepo, fakeDeps } = require('./helpers');

describe('check-paths', () => {
  let repo;
  before(() => {
    repo = createRepo({ config: { extraProtectedPaths: ['migrations/**'] } });
  });
  after(() => repo.cleanup());

  function check(argv, options = {}) {
    const deps = fakeDeps({ cwd: repo.dir, ...options });
    const code = run(argv, deps);
    if (code === 2) {
      assert.equal(deps.out(), '');
      assert.match(deps.err(), /^[^\r\n]+\n$/);
    } else {
      assert.equal(deps.err(), '');
    }
    return { code, deps, json: () => JSON.parse(deps.out()), protectedPaths: () => JSON.parse(deps.out()).protected };
  }

  test('exit 0: nothing protected, and nothing is fetched', () => {
    const result = check(['src/app.js', 'test/$new file.test.js', 'src/a..b.js']);
    assert.equal(result.code, 0, result.deps.err());
    assert.deepEqual(result.protectedPaths(), []);
    assert.ok(!result.deps.calls.some((call) => call.args[0] === 'fetch'));
  });

  test('exit 10: protected, extra and nested paths, in order', () => {
    const result = check(['src/a.js', 'web/package.json', 'db/migrations/1.sql', '.github/workflows/x.yml']);
    assert.equal(result.code, 10);
    assert.deepEqual(result.protectedPaths(), ['web/package.json', 'db/migrations/1.sql', '.github/workflows/x.yml']);
  });

  test('the output counts files and names the translations', () => {
    const result = check(['src/app.js', 'src/i18n/format.js', 'web/locales/en/app.json', 'test/old.test.js', '--new-tests', 'test/new.test.js']);
    assert.equal(result.code, 0, result.deps.err());
    assert.deepEqual(result.json(), { protected: [], translations: ['web/locales/en/app.json'], counted: 3 });
  });

  test('25 planned files with 13 translations count as 12', () => {
    const translations = [
      'lib/l10n/app_en.arb', 'lib/l10n/app_ar.arb', 'po/ar.po', 'po/messages.pot', 'web/i18n/en.json',
      'web/i18n/ar/status.yml', 'src/main/resources/lang/messages.properties', 'App/Resources.resx',
      'ios/en.lproj/Localizable.strings', 'ios/ar.lproj/Localizable.stringsdict', 'android/res/values/strings.xml',
      'android/res/values-ar/strings.xml', 'locale/x.xliff',
    ];
    const code = Array.from({ length: 12 }, (_, i) => `src/status/file${i}.dart`);
    const result = check([...code, ...translations]);
    assert.equal(result.code, 0, result.deps.err());
    assert.equal(result.json().counted, 12);
    assert.deepEqual(result.json().translations, translations);
  });

  test('new test files are checked for protected paths but never counted', () => {
    const result = check(['src/a.js', '--new-tests', 'test/a.test.js', 'test/.env.test']);
    assert.equal(result.code, 10);
    assert.deepEqual(result.json(), { protected: ['test/.env.test'], translations: [], counted: 1 });
    assert.equal(check(['src/a.js', '--new-tests']).json().counted, 1);
    assert.equal(check(['--new-tests', 'test/a.test.js']).code, 2);
    assert.equal(check(['src/a.js', '--new-tests', 'a', '--new-tests', 'b']).code, 2);
    assert.equal(check(['src/a.js', '--new-tests', '/abs/a.test.js']).code, 2);
  });

  test('translationPaths adds patterns', (t) => {
    const other = createRepo({ config: { translationPaths: ['src/strings/*.ts'] } });
    t.after(other.cleanup);
    const result = check(['src/strings/en.ts', 'src/app.ts'], { cwd: other.dir });
    assert.deepEqual(result.json(), { protected: [], translations: ['src/strings/en.ts'], counted: 1 });
  });

  test('exit 2: no path, an empty, absolute or parent path', () => {
    const bad = ['', ' ', '/etc/x', '\\x', '\\\\server\\x', 'C:\\x', 'c:/x', 'c:x', '..', '../x', 'a/../b', 'a\\..\\b'];
    assert.equal(check([]).code, 2);
    for (const each of bad) assert.equal(check(['src/a.js', each]).code, 2, each);
  });

  test('exit 2: settings and git failures', (t) => {
    for (const config of [null, '{ nope', { gitHost: 'svn' }]) {
      const other = createRepo({ config });
      t.after(other.cleanup);
      assert.equal(check(['a.js'], { cwd: other.dir }).code, 2);
    }
    const failing = check(['a.js'], { exec: () => ({ code: 128, stdout: '', stderr: 'fatal: no' }) });
    assert.equal(failing.code, 2);
    assert.match(failing.deps.err(), /fatal: no/);
  });

  test('works from a subfolder', () => {
    repo.write('src/sub/a.txt', 'a');
    const result = check(['package.json'], { cwd: path.join(repo.dir, 'src', 'sub') });
    assert.equal(result.code, 10);
  });
});

test('the command line sets the exit code', () => {
  const script = path.join(__dirname, '..', 'scripts', 'check-paths.js');
  const result = childProcess.spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^usage: check-paths\.js/);
});
