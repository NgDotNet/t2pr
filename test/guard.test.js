'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run } = require('../scripts/guard.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'guard.js');
const raw = String.raw;

function guard(stdin) {
  let stderr = '';
  const code = run([], { stdin, stderr: (text) => { stderr += text; } });
  return { code, stderr };
}

function shell(tool, command) {
  return guard(JSON.stringify({ tool_name: tool, tool_input: { command } }));
}

function expect(code, tools, commands) {
  for (const tool of tools) {
    for (const command of commands) {
      const result = shell(tool, command);
      assert.equal(result.code, code, `${tool}: ${JSON.stringify(command)} ${result.stderr}`);
    }
  }
}

const BOTH = ['Bash', 'PowerShell'];
const blocked = (commands, tools = BOTH) => expect(2, tools, commands);
const allowed = (commands, tools = BOTH) => expect(0, tools, commands);

test('the examples in the design', () => {
  blocked([
    'git  push', 'git.exe push', 'git -C ../x push', 'cd a && git push', 'rtk git push',
    'rtk proxy git push', 'gh -R o/r pr create', 'bash -c "git push"',
  ]);
  allowed(['git stash push', 'git commit -m "fix git push retry"', 'grep "git push" README.md']);
});

test('every blocked subcommand, after options', () => {
  blocked([
    'git push', 'git send-pack origin main', 'git -c a.b=c --no-pager push -u origin x',
    'git --git-dir=.git --work-tree . push', 'git --git-dir .git push', 'GIT push',
    'gh pr create --draft', 'gh pr merge 1 --auto', 'gh api repos/o/r', 'gh pr new',
    'gh --repo=o/r pr merge 1', 'gh pr -R o/r create', 'glab mr create', 'glab -R o/r mr merge 1',
    'glab api projects', 'glab mr accept 1', 'rtk gh pr create', 'rtk -v proxy glab mr create',
    'rtk proxy "git push"',
  ]);
});

test('harmless git and host commands', () => {
  allowed([
    'git status', 'git log --grep push', 'git add push.js', 'git branch -d push',
    'git -C push status', 'git config push.default simple', 'git fetch origin',
    'gh pr list --head t2pr/APP-1 --state all --json url', 'gh pr view create', 'gh repo view',
    'glab mr list', 'rtk git status', 'echo git push', 'ls; node scripts/publish.js --title "git push"',
    'git worktree add .t2pr/worktrees/APP-1 -b t2pr/APP-1 origin/main', 'mygit push', '',
  ]);
});

test('chained commands, groups and redirections', () => {
  blocked([
    'true; git push', 'false || git push', 'ls | git push', 'ls\ngit push', 'ls\r\ngit push',
    'sleep 1 & git push', '(git push)', 'git push 2>&1', 'git push>out.txt', '2>err git push',
    'ls > out.txt; git push', 'git -C "$(pwd)" push', 'git -C $(pwd) push',
    'echo "a" # note\ngit push',
  ]);
  blocked(['{ git push; }', 'if true; then git push; fi', 'for i in 1; do git push; done',
    'GIT_SSH_COMMAND="ssh -v" git push', 'A=1 B=2 git push', '! git push', 'git \\\npush',
    'echo $((1<<2))\ngit push', 'case x in x) git push;; esac',
    'f() { git push; }; f', 'f () {\ngit push\n}', 'function f { git push; }'], ['Bash']);
  blocked(['& git push', 'if ($true) { git push }', '& { git push }', '$out = git push',
    '$out=git push', '$env:X="1"; git push', 'git `\npush', 'g`it push',
    'ForEach-Object { git push }', 'git -C (Get-Location) push', '. git push'], ['PowerShell']);
});

test('quoting', () => {
  blocked(['"git" push', "git 'push'", 'git pu""sh', "git commit -m 'a' && git push"], ['Bash']);
  blocked([raw`\git push`, "$'git' push", raw`git commit -m "say \"hi\"" && git push`], ['Bash']);
  blocked(['git commit -m "say `"hi`"" && git push', "git commit -m 'it''s'; git push"], ['PowerShell']);
  allowed([
    'git commit -m "a; git push"', "git commit -m 'a && git push'", 'git commit -m "x\ngit push"',
    "echo '$(git push)'", 'echo "(git push)"', 'grep -E "a|git push" f', 'ls # ; git push',
    '# git push',
  ]);
  allowed([raw`echo "\$(git push)"`, raw`git commit -m "say \"git push\"; ok"`,
    raw`git commit -m "use \`git push\` later"`, "git commit -m 'run `git push`'"], ['Bash']);
  allowed(['git commit -m "use `"git push`"; ok"', 'git commit -m "`$(git push)"',
    "git commit -m 'it''s; git push'", '<# ; git push #> ls'], ['PowerShell']);
});

test('substitutions', () => {
  blocked(['echo $(git push)', 'echo "$(git push)"', 'x="a $(cd b && git push) c"',
    'echo $(echo $(git push))']);
  blocked(['echo `git push`', 'echo "`git push`"', 'cat <(git push)'], ['Bash']);
});

test('here-documents and here-strings', () => {
  const message = (body) => `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;
  allowed([
    message('APP-1: retry\n\ngit push failed; it\'s "fixed" now :)\ngit push\n$(git push)'),
    'cat > notes.md <<EOF\ngit push\nEOF\nls',
    'cat <<-END\n\tgit push\n\tEND',
  ], ['Bash']);
  blocked([
    `${message('text')} && git push`,
    'cat <<EOF\n$(git push)\nEOF',
    'cat <<EOF\ntext\nEOF\ngit push',
    'cat <<EOF && git push\ntext\nEOF',
    'bash <<EOF\ngit push\nEOF',
    "sh -s <<'EOF'\ncd a\ngit push\nEOF",
    'bash <<< "git push"',
  ], ['Bash']);
  allowed([
    "git commit -m @'\nfix\ngit push\nit's done\n'@",
    'git commit -m @"\nsay "git push"\n"@',
  ], ['PowerShell']);
  blocked([
    'git commit -m @"\n$(git push)\n"@',
    "git commit -m @'\nx\n'@; git push",
  ], ['PowerShell']);
});

test('strings run by another shell', () => {
  blocked([
    'bash -c "git push"', "sh -c 'cd a && git push'", 'bash -lc "git push"',
    'bash -e -o pipefail -c "git push"', 'bash --norc -c "rtk git push"',
    "pwsh -Command 'git push'", 'pwsh -NoProfile -c "git push"', 'pwsh -c git push',
    'powershell.exe -ExecutionPolicy Bypass -Command "& git push"', 'powershell "git push"',
    'cmd /c "git push"', 'cmd /c git push', 'cmd.exe /d /s /c "cd a & git push"',
    'cmd //c "git push"', `bash -c "sh -c 'git push'"`, `cmd /c "bash -c 'git push'"`,
    `pwsh -enc ${Buffer.from('git push', 'utf16le').toString('base64')}`,
    'rtk proxy bash -c "git push"', 'pwsh -Interactive -c "git push"',
  ]);
  allowed([
    'bash -c "git status"', `bash -c "git commit -m 'git push'"`, 'bash script.sh',
    `pwsh -Command "git commit -m 'x; git push'"`, `cmd /c echo "a & git push"`,
    'pwsh -File build.ps1', 'bash -c "grep \'git push\' README.md"',
  ]);
});

test('Windows program paths', () => {
  blocked([
    raw`"C:\Program Files\Git\cmd\git.exe" push`,
    raw`"C:\Program Files\Git\bin\GIT.EXE" -C "D:\my repo" push`,
    '"C:/Program Files/Git/cmd/git.exe" push',
    raw`"C:\Program Files\GitHub CLI\gh.exe" pr create`,
    raw`cmd /c '"C:\Program Files\Git\cmd\git.exe" push'`,
    raw`cmd /c '""C:\Program Files\Git\cmd\git.exe" push"'`,
  ], ['Bash']);
  blocked([
    raw`& "C:\Program Files\Git\cmd\git.exe" push`,
    raw`& 'C:\Program Files\Git\cmd\git.exe' push`,
    raw`C:\Git\cmd\git.exe push`,
    raw`cmd /c "C:\Program Files\Git\cmd\git.exe" push`,
  ], ['PowerShell']);
  allowed([raw`"C:\Program Files\Git\cmd\git.exe" status`, raw`ls "C:\tools\git push"`]);
});

test('connector tools are blocked and other tools are not', () => {
  const result = guard(JSON.stringify({ tool_name: 'mcp__atlassian__getIssue', tool_input: {} }));
  assert.equal(result.code, 2);
  assert.match(result.stderr, /connector/);
  assert.equal(guard('{"tool_name":"Read","tool_input":{"file_path":"a"}}').code, 0);
});

test('Monitor commands are checked like Bash', () => {
  blocked(['git push', 'while true; do git push; sleep 5; done', 'tail -f log | rtk git push',
    'gh pr merge 1', 'bash -c "git push"'], ['Monitor']);
  allowed(['tail -f app.log | grep "git push"', 'git status'], ['Monitor']);
});

test('a Monitor call without a command is allowed', () => {
  const monitor = (toolInput) => guard(JSON.stringify({ tool_name: 'Monitor', tool_input: toolInput }));
  assert.equal(monitor({ ws: { url: 'wss://example.test' }, description: 'events' }).code, 0);
  assert.equal(monitor(undefined).code, 2);
  assert.equal(monitor('git push').code, 2);
  assert.equal(monitor({ command: 1 }).code, 2);
  assert.equal(monitor({ command: null }).code, 2);
});

test('a blocked push says why', () => {
  assert.match(shell('Bash', 'git push').stderr, /publish\.js.*does not merge/);
});

test('unreadable input is blocked', () => {
  for (const stdin of [
    '', 'not json', 'null', '{}', '[]', '{"tool_name":5}', '{"tool_name":"Bash"}',
    '{"tool_name":"Bash","tool_input":{}}', '{"tool_name":"PowerShell","tool_input":{"command":1}}',
    undefined,
  ]) {
    const result = guard(stdin);
    assert.equal(result.code, 2, String(stdin));
    assert.match(result.stderr, /t2pr guard/);
  }
});

test('commands that cannot be parsed are blocked', () => {
  blocked(['echo "open', "echo 'open", 'echo $(ls', `${'$('.repeat(5000)}ls${')'.repeat(5000)}`]);
});

test('the script reads standard input and sets the exit code', () => {
  const spawn = (input) => spawnSync(process.execPath, [SCRIPT], { input, encoding: 'utf8' });
  const call = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });

  const push = spawn(call('git push'));
  assert.equal(push.status, 2);
  assert.match(push.stderr, /t2pr guard: "git push" is blocked/);

  const status = spawn(call('git status'));
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stderr, '');

  assert.equal(spawn('').status, 2);
  assert.equal(spawn('{').status, 2);
});
