'use strict';

// PreToolUse hook: blocks direct push and merge commands, and every connector
// (MCP) tool. Exit 0 allows the call, exit 2 blocks it. Every failure blocks.

const BLOCK = 2;
const ALLOW = 0;
const MAX_DEPTH = 30;
// Stands in for the unknown result of $(...), (...) and {...} inside a command.
const SUBST = '$()';

// Reads shell text into a flat list of simple commands, each {words, stdin}.
// Commands inside substitutions, groups and script blocks are listed too.
// `dialect` is 'bash', 'ps' (PowerShell) or 'cmd'.
class Scanner {
  constructor(src, dialect, out, depth) {
    if (depth > MAX_DEPTH) throw new Error('command is nested too deeply');
    this.src = src;
    this.dialect = dialect;
    this.out = out;
    this.depth = depth;
    this.pos = 0;
    this.heredocs = [];
  }

  // Reads commands up to `closer`, or to the end of the text when it is null.
  list(closer) {
    if (++this.depth > MAX_DEPTH) throw new Error('command is nested too deeply');
    const { src, dialect } = this;
    let cmd = { words: [], stdin: [] };
    let word = null;
    let redirect = null; // the next word is a redirection target, not an argument

    const add = (text) => { word = (word === null ? '' : word) + text; };
    const endWord = () => {
      if (word === null) return;
      if (redirect === null) cmd.words.push(word);
      else if (redirect === 'herestring') cmd.stdin.push(word);
      word = null;
      redirect = null;
    };
    const endCommand = () => {
      endWord();
      redirect = null;
      if (cmd.words.length) this.out.push(cmd);
      cmd = { words: [], stdin: [] };
    };

    while (this.pos < src.length) {
      const c = src[this.pos];
      const next = src[this.pos + 1];

      if (c === closer) {
        this.pos++;
        endCommand();
        this.depth--;
        return;
      }

      if (c === ' ' || c === '\t') {
        endWord();
        this.pos++;
      } else if (c === '\n') {
        endCommand();
        this.pos++;
        this.readHeredocs();
      } else if (c === '#' && word === null && dialect !== 'cmd') {
        while (this.pos < src.length && src[this.pos] !== '\n') this.pos++;
      } else if (dialect === 'ps' && c === '<' && next === '#') {
        const end = src.indexOf('#>', this.pos + 2);
        this.pos = end < 0 ? src.length : end + 2;
      } else if (dialect === 'ps' && c === '@' && (next === "'" || next === '"') && this.hereString(add)) {
        // consumed by hereString
      } else if ((dialect === 'bash' && c === '\\') || (dialect === 'ps' && c === '`') || (dialect === 'cmd' && c === '^')) {
        this.pos += 2;
        if (next !== undefined && next !== '\n') add(dialect === 'ps' ? psEscape(next) : next);
      } else if (c === "'" && dialect !== 'cmd') {
        add(this.singleQuoted());
      } else if (c === '"') {
        this.pos++;
        add(this.doubleQuoted());
      } else if (dialect === 'bash' && c === '$' && next === "'") {
        this.pos++;
        add(this.ansiQuoted());
      } else if (dialect === 'bash' && c === '$' && next === '"') {
        this.pos++;
      } else if (dialect !== 'cmd' && c === '$' && next === '(') {
        this.pos += 2;
        this.list(')');
        add(SUBST);
      } else if (dialect === 'ps' && c === '$' && next === '{') {
        const end = src.indexOf('}', this.pos + 2);
        const stop = end < 0 ? src.length : end + 1;
        add(src.slice(this.pos, stop));
        this.pos = stop;
      } else if (dialect === 'bash' && c === '`') {
        this.backticks();
        add(SUBST);
      } else if (dialect === 'bash' && c === '(' && /^\([ \t]*\)/.test(src.slice(this.pos))) {
        // name() starts a function body, which is read as its own command.
        endCommand();
        this.pos = src.indexOf(')', this.pos) + 1;
      } else if (c === '(' || (c === '{' && dialect === 'ps')) {
        this.pos++;
        this.list(c === '(' ? ')' : '}');
        add(SUBST);
      } else if (c === ')' || (c === '}' && dialect === 'ps')) {
        endCommand();
        this.pos++;
      } else if (c === '>' || c === '<' || (c === '&' && next === '>')) {
        if (word !== null && /^(\d+|\*)$/.test(word)) word = null; // the 2 in 2>&1
        else endWord();
        if (dialect === 'bash' && c === '<' && next === '<' && src[this.pos + 2] !== '<') {
          this.pos += 2;
          this.heredocStart(cmd);
        } else {
          const op = /^(<<<|&>>|&>|>>|>&|<&|>\||>|<)/.exec(src.slice(this.pos, this.pos + 3))[0];
          this.pos += op.length;
          redirect = op === '<<<' ? 'herestring' : 'file';
        }
      } else if (c === ';' || c === '&' || c === '|') {
        endCommand();
        this.pos++;
      } else {
        add(c);
        this.pos++;
      }
    }

    if (closer !== null) throw new Error(`missing "${closer}"`);
    endCommand();
    this.depth--;
  }

  unterminated() {
    // cmd accepts an unbalanced quote; the other shells reject the command.
    if (this.dialect !== 'cmd') throw new Error('unterminated quote');
  }

  singleQuoted() {
    const { src } = this;
    let text = '';
    for (this.pos++; this.pos < src.length; this.pos++) {
      if (src[this.pos] !== "'") {
        text += src[this.pos];
      } else if (this.dialect === 'ps' && src[this.pos + 1] === "'") {
        text += "'";
        this.pos++;
      } else {
        this.pos++;
        return text;
      }
    }
    this.unterminated();
    return text;
  }

  ansiQuoted() {
    const { src } = this;
    let text = '';
    for (this.pos++; this.pos < src.length; this.pos++) {
      const c = src[this.pos];
      if (c === "'") {
        this.pos++;
        return text;
      }
      if (c === '\\' && this.pos + 1 < src.length) {
        const e = src[++this.pos];
        text += e === 'n' ? '\n' : e === 't' ? '\t' : e;
      } else {
        text += c;
      }
    }
    this.unterminated();
    return text;
  }

  // Starts after the opening quote. With `raw`, reads a here-document body:
  // quotes are ordinary characters and only the substitutions matter.
  doubleQuoted(raw = false) {
    const { src, dialect } = this;
    let text = '';
    while (this.pos < src.length) {
      const c = src[this.pos];
      const next = src[this.pos + 1];
      if (c === '"' && !raw) {
        if (dialect !== 'bash' && next === '"') {
          text += '"';
          this.pos += 2;
          continue;
        }
        this.pos++;
        return text;
      }
      if (dialect === 'bash' && c === '\\' && next !== undefined && '\\"$`\n'.includes(next)) {
        if (next !== '\n') text += next;
        this.pos += 2;
      } else if (dialect === 'ps' && c === '`' && next !== undefined) {
        text += psEscape(next);
        this.pos += 2;
      } else if (dialect !== 'cmd' && c === '$' && next === '(') {
        this.pos += 2;
        this.list(')');
        text += SUBST;
      } else if (dialect === 'bash' && c === '`') {
        this.backticks();
        text += SUBST;
      } else {
        text += c;
        this.pos++;
      }
    }
    if (!raw) this.unterminated();
    return text;
  }

  backticks() {
    const { src } = this;
    let inner = '';
    for (this.pos++; this.pos < src.length; this.pos++) {
      const c = src[this.pos];
      if (c === '`') {
        this.pos++;
        new Scanner(inner, 'bash', this.out, this.depth + 1).list(null);
        return;
      }
      if (c === '\\' && '`\\$'.includes(src[this.pos + 1] || ' ')) inner += src[++this.pos];
      else inner += c;
    }
    throw new Error('unterminated backtick');
  }

  // PowerShell @'...'@ and @"..."@. Returns false if this is not one.
  hereString(add) {
    const { src } = this;
    const quote = src[this.pos + 1];
    const open = /^@["'][ \t]*\n/.exec(src.slice(this.pos));
    if (!open) return false;
    const start = this.pos + open[0].length;
    const end = src.indexOf(`\n${quote}@`, start - 1);
    if (end < 0) throw new Error('unterminated here-string');
    const body = src.slice(start, Math.max(start, end));
    if (quote === '"') this.substitutions(body);
    add(body);
    this.pos = end + 3;
    return true;
  }

  // Runs the substitutions found in text that the shell expands.
  substitutions(body) {
    new Scanner(body, this.dialect, this.out, this.depth + 1).doubleQuoted(true);
  }

  // Starts after "<<". The body is read at the next new line.
  heredocStart(cmd) {
    const match = /^(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|<>()'"\\])+)/.exec(this.src.slice(this.pos));
    if (!match) return;
    this.pos += match[0].length;
    this.heredocs.push({
      strip: match[1] === '-',
      delimiter: match[2].replace(/['"\\]/g, ''),
      quoted: /['"\\]/.test(match[2]),
      cmd,
    });
  }

  readHeredocs() {
    for (const doc of this.heredocs.splice(0)) {
      const lines = [];
      let at = this.pos;
      while (at < this.src.length) {
        let end = this.src.indexOf('\n', at);
        if (end < 0) end = this.src.length;
        let line = this.src.slice(at, end);
        if (doc.strip) line = line.replace(/^\t+/, '');
        at = end + 1;
        if (line === doc.delimiter) {
          const body = lines.join('\n');
          this.pos = Math.min(at, this.src.length);
          doc.cmd.stdin.push(body);
          if (!doc.quoted) this.substitutions(body);
          break;
        }
        lines.push(line);
      }
      // With no closing line, nothing is skipped: the lines are read as commands.
    }
  }
}

function psEscape(c) {
  return c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c;
}

function programName(word) {
  return word.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
}

const KEYWORDS = {
  bash: new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', 'time', 'coproc', '!', '{', '}']),
  ps: new Set(['.', 'return', 'throw']),
  cmd: new Set(['call']),
};

// Drops what precedes the program: keywords, assignments and the rtk wrappers.
function stripPrefixes(words, dialect) {
  const rest = words.slice();
  if (dialect === 'cmd' && rest.length) rest[0] = rest[0].replace(/^@+/, '');
  let wrapped = false;
  while (rest.length) {
    const word = rest[0];
    if (word === '' || word === '&' || KEYWORDS[dialect].has(word)) {
      rest.shift();
    } else if (dialect === 'bash' && /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(word)) {
      rest.shift();
    } else if (dialect === 'bash' && word === 'function') {
      rest.splice(0, 2);
    } else if (dialect === 'ps' && word.startsWith('$') && /^[-+*/]?=/.test(rest[1] || '')) {
      // $x = git ...   and   $x =git ...
      const value = rest[1].replace(/^[-+*/]?=/, '');
      rest.splice(0, 2, value);
    } else if (dialect === 'ps' && /^\$[\w:{}]+[-+*/]?=/.test(word)) {
      // $x=git ...   and   $x= git ...
      rest[0] = word.slice(word.indexOf('=') + 1);
    } else if (programName(word) === 'rtk') {
      rest.shift();
      while (rest.length && rest[0].startsWith('-')) rest.shift();
      if (rest[0] === 'proxy') {
        rest.shift();
        while (rest.length && rest[0].startsWith('-')) rest.shift();
      }
      wrapped = true;
    } else {
      break;
    }
  }
  return { rest, wrapped };
}

// The first `count` arguments that are not options or option values.
function positionals(args, valueOptions, count) {
  const found = [];
  for (let i = 0; i < args.length && found.length < count; i++) {
    if (valueOptions.has(args[i])) i++;
    else if (!args[i].startsWith('-')) found.push(args[i].toLowerCase());
  }
  return found;
}

const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace',
  '--super-prefix', '--config-env', '--attr-source']);
const HOST_VALUE_OPTIONS = new Set(['-R', '--repo', '--hostname']);

function blockedCommand(program, args) {
  if (program === 'git') {
    const [sub] = positionals(args, GIT_VALUE_OPTIONS, 1);
    if (sub === 'push' || sub === 'send-pack') return `git ${sub}`;
  } else if (program === 'gh' || program === 'glab') {
    const request = program === 'gh' ? 'pr' : 'mr';
    const [group, action] = positionals(args, HOST_VALUE_OPTIONS, 2);
    if (group === 'api') return `${program} api`;
    // "new" and "accept" are built-in aliases of "create" and "merge".
    const actions = program === 'gh' ? ['create', 'new', 'merge'] : ['create', 'new', 'merge', 'accept'];
    if (group === request && actions.includes(action)) return `${program} ${request} ${action}`;
  }
  return null;
}

const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);

// The script a bash or sh call runs: from -c, or else from its standard input.
function posixScripts(args, stdin) {
  let fromString = false;
  let fromStdin = false;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { i++; break; }
    if (!/^[-+]./.test(arg)) break;
    if (/^-[A-Za-z]*c/.test(arg)) fromString = true;
    if (/^-[A-Za-z]*s/.test(arg)) fromStdin = true;
    if (/^[-+][A-Za-z]*[oO]$/.test(arg) || arg === '--rcfile' || arg === '--init-file') i++;
  }
  if (fromString) return i < args.length ? [args[i]] : [];
  return fromStdin || i >= args.length ? stdin : [];
}

// The script a pwsh or powershell call runs.
function powershellScripts(args, stdin) {
  const script = (from) => {
    const rest = args.slice(from);
    if (rest.length === 0 || (rest.length === 1 && rest[0] === '-')) return stdin;
    return [rest.join(' ')];
  };
  for (let i = 0; i < args.length; i++) {
    const option = /^(?:--?|\/)([A-Za-z]+)$/.exec(args[i]);
    if (!option) return args[i] === '-' ? stdin : script(i);
    const name = option[1].toLowerCase();
    if ('command'.startsWith(name) || name === 'commandwithargs' || name === 'cwa') return script(i + 1);
    if (name === 'ec' || 'encodedcommand'.startsWith(name)) {
      return [Buffer.from(args[i + 1] || '', 'base64').toString('utf16le')];
    }
    if ('file'.startsWith(name)) return [];
    if (/^(ex|ep$|w|inp|if$|o|v|conf|settings|custom)/.test(name)) i++;
  }
  return stdin;
}

// The script a "cmd /c" or "cmd /k" call runs. Git Bash writes it as //c.
function cmdScripts(args, stdin) {
  for (let i = 0; i < args.length; i++) {
    const match = /^\/\/?[ck](.*)$/is.exec(args[i]);
    if (!match) continue;
    const rest = (match[1] ? [match[1]] : []).concat(args.slice(i + 1));
    let script = rest.length === 1
      ? rest[0]
      : rest.map((a) => (/\s/.test(a) && !a.includes('"') ? `"${a}"` : a)).join(' ');
    // cmd removes the outer pair from ""C:\path with spaces\git.exe" push"
    if (script.startsWith('""') && script.endsWith('"')) script = script.slice(1, -1);
    return [script];
  }
  return stdin;
}

// The words of the first simple command in Bash text, after quotes and escapes
// are resolved and keywords, assignments and wrappers are dropped.
function bashWords(text) {
  const commands = [];
  new Scanner(text, 'bash', commands, 0).list(null);
  return commands.length ? stripPrefixes(commands[0].words, 'bash').rest : [];
}

// Returns the name of the first blocked command in `text`, or null.
function findBlocked(text, dialect, depth = 0) {
  const commands = [];
  new Scanner(text.replace(/\r\n?/g, '\n'), dialect, commands, depth).list(null);

  for (const { words, stdin } of commands) {
    const { rest, wrapped } = stripPrefixes(words, dialect);
    if (!rest.length) continue;
    const program = programName(rest[0]);
    const args = rest.slice(1);

    const blocked = blockedCommand(program, args);
    if (blocked) return blocked;

    let inner = dialect;
    let scripts = [];
    if (POSIX_SHELLS.has(program)) {
      inner = 'bash';
      scripts = posixScripts(args, stdin);
    } else if (program === 'pwsh' || program === 'powershell') {
      inner = 'ps';
      scripts = powershellScripts(args, stdin);
    } else if (program === 'cmd') {
      inner = 'cmd';
      scripts = cmdScripts(args, stdin);
    } else if (wrapped && rest.length === 1 && /\s/.test(rest[0])) {
      scripts = [rest[0]]; // rtk proxy "git push"
    }
    for (const script of scripts) {
      const found = findBlocked(script, inner, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

// Returns why the call is blocked, or null to allow it. Throws on bad input.
function check(input) {
  const call = JSON.parse(input.replace(/^\uFEFF/, ''));
  const name = call && call.tool_name;
  if (typeof name !== 'string' || !name) throw new Error('no tool_name in the hook input');
  if (name.startsWith('mcp__')) {
    return `connector tool ${name} is blocked: a t2pr run uses no connectors.`;
  }
  if (name !== 'Bash' && name !== 'PowerShell' && name !== 'Monitor') return null;
  const toolInput = call.tool_input;
  const command = toolInput && toolInput.command;
  // Monitor can watch a source other than a command, such as a websocket.
  if (name === 'Monitor' && command === undefined && toolInput && typeof toolInput === 'object') return null;
  if (typeof command !== 'string') throw new Error('no command in the hook input');
  const blocked = findBlocked(command, name === 'PowerShell' ? 'ps' : 'bash');
  if (!blocked) return null;
  return `"${blocked}" is blocked: pushes and pull requests go through publish.js, ` +
    'and the run does not merge. Do not retry this another way.';
}

function run(argv, deps) {
  try {
    const reason = check(deps.stdin);
    if (reason === null) return ALLOW;
    deps.stderr(`t2pr guard: ${reason}\n`);
  } catch (error) {
    deps.stderr(`t2pr guard: blocked because the call could not be checked (${error.message}).\n`);
  }
  return BLOCK;
}

module.exports = { run, findBlocked, blockedCommand, programName, bashWords };

if (require.main === module) {
  // Stays 2 unless the check completes and allows the call.
  process.exitCode = BLOCK;
  process.on('uncaughtException', () => process.exit(BLOCK));
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('error', () => process.exit(BLOCK));
  process.stdin.on('end', () => {
    process.exitCode = run(process.argv.slice(2), {
      stdin: Buffer.concat(chunks).toString('utf8'),
      stderr: (text) => process.stderr.write(text),
    });
  });
}
