# t2pr Setup and Doctor Commands

*   **Author:** NgDotNet
*   **Status:** Implemented (live-check endpoint and session premises still unverified)
*   **Date:** 2026-12-15

--------------------------------------------------------------------------------

## Overview

This design adds two commands that a user types themselves:

*   `/t2pr:setup` asks the user a few questions in chat, reads what it can from
    git, and writes the files that `/t2pr:start` needs: `.t2pr.json`, three
    `.gitignore` entries, and `.claude/settings.local.json`. The settings file
    gets the user's email and a placeholder where the Jira token goes. The user
    pastes the real token in by hand.
*   `/t2pr:doctor` reads the project and reports whether `/t2pr:start` is ready
    to run. It never changes anything. It also makes two requests to Atlassian
    (a tenant lookup and one authenticated call) to check that the token works.

A script, `scripts/setup.js`, does all validation and file writing. The slash
command only collects answers and passes them to the script. The model never
reads or writes `.claude/settings.local.json`.

## Background

This document changes the `/t2pr:start` plugin. Terms used below:

*   **`start`**: the `/t2pr:start` skill, which turns a Jira bug ticket into a
    draft pull request. Its design is in `docs/designs/t2pr-start.md`; its setup
    steps are in `docs/start-setup.md`.
*   **preflight**: `scripts/preflight.js`, the script `start` runs first. It
    checks the project and stops the run on any failure.
*   **`jira-fetch.js`**: the script that reads one ticket from Jira.
*   **guard**: `scripts/guard.js`, a hook that `start` registers to block
    commands that push code.
*   **`deps`**: an object of injected functions (git and process calls, file
    reads, HTTP requests, environment) that every script takes as
    `run(argv, deps)`. Tests pass fakes (`fakeDeps`, `fakeJira`).
*   **scrubber** and **last-guard replacement**: two steps that remove
    credential values from text before a script prints it.
*   **`canonical(folder)`**: the normalized form of a folder path, used to
    compare two paths.

## The Problem

Setup today is six manual steps across four files (see `docs/start-setup.md`):
install the plugin, edit `.gitignore`, write `.t2pr.json`, create a Jira token,
write `.claude/settings.local.json`, then run. Three things go wrong:

1.  **Mistakes show up late.** A wrong or dummy token passes `preflight.js`,
    which only checks that the variable is not empty. The failure then appears
    in `jira-fetch.js` as exit code 3, a code that also covers 403 and 404. The
    message gives a status number but no meaning, so the user cannot easily tell
    a bad token from a wrong site or a missing permission.
2.  **A placeholder looks like a token.** Nothing marks a value as "paste the
    real token here", so a junk Basic auth header can be sent to Atlassian.
3.  **No way to ask "is it working?"** After a token expires or is renewed, the
    only test is to start a real run. The docs require users to set a token
    expiry, so this will happen.

The proposed fix: one command to write the files correctly, one command to
check them, and a shared rule that a placeholder token is rejected before any
request to Jira.

There is also a timing trap. The `env` block in `.claude/settings.local.json` is
read only when a Claude Code session starts. A user who pastes the token and
runs doctor in the same session sees "missing" or the old placeholder. The
setup output and the doctor report both have to say this plainly.

## Goals

*   After the plugin is installed, a first-time user reaches a working
    `/t2pr:start` with one chat command, one
    manual edit (the token), and one restart.
*   Setup never writes or prints a pasted token. A token pasted into chat is
    already in the transcript and must be revoked. No file holding a token is
    ever unignored by git.
*   Re-running setup keeps every key in `settings.local.json` and any real
    token. A confirmed replace of `.t2pr.json` discards unknown fields after
    listing them. A second run with the same answers changes nothing.
*   Doctor says whether the project is ready, names the most likely cause of
    each failure (or says "not verified" where the result is ambiguous), and
    changes nothing.
*   A placeholder token is rejected before any request to Jira in
    `jira-fetch.js` and doctor. Preflight reports it as a failure and still runs
    its other checks, as it does for a missing token today.
*   Each check has one implementation, shared by preflight and doctor.
*   The deterministic parts (validation, merging, writing, the live Jira check)
    are scripts with unit tests, following the repo convention of
    `run(argv, deps)` plus `test/<name>.test.js`.

## Non-Goals

*   Setup does not ask for, accept, or store the real token. If the value of
    `T2PR_JIRA_TOKEN` from the environment appears in the answers, setup does
    not write it and tells the user to revoke it.
*   Doctor does not fix anything. It does not run `setupCommand` or
    `testCommand`, and its output says so.
*   No interview for optional fields (`bugTypes`,
    `stepsField`, `extraProtectedPaths`, `translationPaths`, `titleTemplate`,
    `featureTitleTemplate`, `prBody`). Setup states that
    defaults apply and points to the docs. It does not call Jira to find
    `stepsField`.
*   Setup does not untrack files (`git rm --cached`), create the Jira token,
    install the plugin, or change git host settings.
*   Neither command is meant to be started by the model. Both set
    `disable-model-invocation: true`, which is intended to stop that. This is
    not yet verified (see `docs/start-setup.md`, "Not yet verified").
*   No clipboard capture of the token in the first release. It is OS-specific and
    can pick up stale clipboard text.
*   No claim that a `read:jira-work` scoped token is enough for the live check
    until it has been tried against a real token.

## Open Questions

*   **Live-check endpoint**: Which Jira call can a `read:jira-work` scoped token
    make? Candidates: `GET /rest/api/2/search/jql?jql=project="<KEY>"&maxResults=1&fields=key`
    (first choice; the older `/rest/api/2/search` is removed and answers HTTP 410),
    `/rest/api/2/project/<KEY>` and `/rest/api/2/myself` (both may need other
    scopes). None is verified. Until it is, doctor reports an unclear 403 as
    "not verified", not "invalid". This must be tried with a real scoped token
    before doctor ships, and the result recorded in `docs/start-setup.md` under
    "Not yet verified".
*   **Token prefix**: Do scoped tokens always start with `ATATT`? If yes, it is a
    second placeholder signal. Unverified; the exact-match constant works
    without it. Setup does not use the prefix; it may become a signal later.
*   **Permission prompts**: Does Claude Code prompt when a script writes
    `.claude/settings.local.json`? Unit tests cannot answer this. It goes on the
    manual checklist. If the prompt spoils the flow, a terminal-only script is
    the fallback.
*   **Env timing**: Is the `env` block in `.claude/settings.local.json` read
    only when a Claude Code session starts? The restart steps assume it. It has
    not been tested. It goes on the manual checklist.

## Critical User Journeys (CUJs)

### CUJ 1: First-time setup

*   **Given**: A git repo with an `origin` remote, the t2pr plugin installed, no
    `.t2pr.json`, and the session started at the repository root.
*   **When**: The user runs `/t2pr:setup`, confirms the values derived from git,
    answers for the Jira site, project key and test command, and confirms the
    exact allow-rule strings.
*   **Then**: `.gitignore`, `.t2pr.json` and `.claude/settings.local.json` exist
    and the ignore rules are confirmed by `git check-ignore`. The settings file
    holds the user's email and the placeholder token. The final message lists, in
    order: create a token, paste it over the placeholder in the named file,
    restart Claude Code, run `/t2pr:doctor`.

### CUJ 2: Doctor after a restart

*   **Given**: The user pasted a real token and started a new session.
*   **When**: The user runs `/t2pr:doctor`.
*   **Then**: Every check is listed once with `ok`, `fail`, `warn` or `skipped`.
    The live Jira check passes. The verdict reads "Setup looks ready for /t2pr:start". Exit
    code 0.

### CUJ 3: Doctor catches a leftover placeholder

*   **Given**: The user ran setup and has not yet replaced the token.
*   **When**: The user runs `/t2pr:doctor`.
*   **Then**: Doctor reports the placeholder, makes no request to Jira, and names
    the file and key to edit. Exit code 2.

### CUJ 4: Re-running setup on a configured project

*   **Given**: `.t2pr.json` exists and `settings.local.json` holds a real token.
*   **When**: The user runs `/t2pr:setup`.
*   **Then**: Setup asks one question: "Already configured. Replace it?" It lists
    any unknown fields that a replace would discard. On "no" it stops and points
    to doctor. On "yes" it re-runs the interview and replaces `.t2pr.json`. The
    real token is kept and never printed. No backup is made.

## Technical Plan (Architecture)

### Division of work

The slash command is the user's entry point, but it does not write files. Each
skill is a short prompt that runs one script.

*   `skills/setup/SKILL.md` runs the interview in chat. It then calls
    `node scripts/setup.js` with the answers as JSON on stdin (a heredoc in the
    Bash tool). Quoting an email or a test command on the command line is
    fragile, so argv is not used.
*   `scripts/setup.js` validates the answers with `validateConfig`, plans every
    file change, and writes only if the whole plan is valid. `--plan` prints the
    plan and writes nothing; tests use it.
*   `skills/doctor/SKILL.md` runs `node scripts/doctor.js` and shows its output.
*   `scripts/doctor.js` runs all checks and prints the report.

The model never reads or writes `.claude/settings.local.json`. The reason: that
file may hold the real token, and anything the model reads enters the
transcript. `skills/start/SKILL.md` already says not to read it.

```text
/t2pr:setup (SKILL.md: interview only)
   | JSON answers on stdin
   v
scripts/setup.js ---> lib/config.js  (validateConfig, constants, redact)
   |   plan -> write: .gitignore, .t2pr.json, .claude/settings.local.json
   v
printed summary + "Next:" steps

/t2pr:doctor (SKILL.md: run and show)
   v
scripts/doctor.js ---> lib/checks.js ---> lib/config.js
                 \---> lib/jira.js   (one live request)

scripts/preflight.js ---> lib/checks.js (gating subset)
scripts/jira-fetch.js ---> lib/jira.js  (transport moved out)
```

### Shared constants (`scripts/lib/config.js`)

*   `PLACEHOLDER_TOKEN`: one exported string that is plainly fake and says what
    to do (it replaces `paste-the-token-here` in the docs). Setup writes it.
    Preflight, `jira-fetch.js` and doctor reject a token that equals it, before
    any request to Jira.
*   `CONFIG_FILE`, `SETTINGS_FILE`, the list of required `.gitignore` entries,
    `redact`, and `canonical()` are exported so that no script keeps its own
    copy. `canonical()` moves out of `preflight.js`.
*   `loadConfig(deps, {fetch = true} = {})`: with `fetch: false` it skips
    `git fetch origin` and does nothing else differently. Doctor passes
    `fetch: false`. Preflight and `start` keep the default.

### Shared checks (`scripts/lib/checks.js`)

Each check is a function that returns `{id, status, detail, fix}`, where status
is `ok`, `fail`, `warn` or `skipped`. A check that depends on an earlier one
returns `skipped` when that one failed, as `preflight.js` does today with its
`attempt()` and `skipped[]` pattern. Preflight runs the gating subset (git,
config valid, credentials present and not the placeholder, ignore rules, repo
root, origin match, key prefix, `gh repo view` on GitHub). The only output
changes are: the credential line prints `placeholder` for a placeholder token,
one new failure message for it, and one trailing stderr line on failure. Exit
codes, failure order and skipped labels do not change, because
`skills/start/SKILL.md` and `test/preflight.test.js` depend on them.

Doctor runs the same checks plus:

*   Node 18 or later.
*   Token state: the settings file holds the placeholder, holds a different
    value than this session, matches this session, or is unset. Doctor reads the
    file inside its script and compares by equality. It prints none of the value.
*   Allow rules present for `setupCommand` and `testCommand`; a `git push` allow
    rule present (a warning, because `start` asks for it).
*   The live Jira check (below).
*   Leftover `t2pr/*` worktrees (warning). Its fix text: "continue each with /t2pr:start <KEY> in a new session; to discard one, run git worktree remove --force <path> and git branch -D <branch>, which delete its unpushed commits" (see [t2pr-start-interactive.md](t2pr-start-interactive.md)).

Doctor does not run `setupCommand` or `testCommand`, and its header says so.
Doctor does not abort at the first failure; it reports all of them.

### Live Jira check (`scripts/lib/jira.js`)

`getJson`, the scrubber, and the cloudId lookup move out of `jira-fetch.js` so
that doctor uses the same two-step path as a real run: `GET
https://<site>/_edge/tenant_info` (no credentials) for the cloudId, then one
authenticated request to `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/2/...`.
A green live check shows that the token authenticates and that the probe can
see the project. It does not show that `start` will succeed: `start` reads one
issue and also needs the git, `gh` and branch checks.

*   The authenticated request is a project-scoped search, with the path built by
    one named function, `liveCheckPath` (see Open Questions).
*   Two requests per run (the tenant lookup, then one authenticated call), no
    retries, no redirect following.
*   Skipped when `config`, `email`, `token` or `origin` failed, when the token
    is the placeholder, or when the settings file holds a real token that
    differs from the session's (the fix is then to restart Claude Code).
*   `getJson` today folds every 4xx into one message. The moved version returns
    the status so doctor can tell them apart.

| Result | Doctor reports |
| --- | --- |
| 200 | ok |
| 400 on the search, with the JQL error for an unknown project | failure: project does not exist or is not visible to this account |
| any other 400 on the search | not verified: Jira rejected the query |
| 401 | email or token is wrong |
| 403 | missing scope or no permission to browse the project ("not verified" until the endpoint is tried) |
| 404 on `tenant_info` | `jiraSite` is wrong |
| 404 on the search | not verified: project not visible or endpoint moved |
| 429, 5xx, timeout, network error | "could not check", not a config failure |

Response bodies are never echoed. Doctor exit codes: 0 no failures, 2 failures,
3 no failures but at least one "could not check".

### Setup flow and file rules

Before it writes anything, setup stops with a clear message if the folder is
not a git repo, `origin` is missing, the session is not at the repository root,
or the folder is a linked worktree. It derives, then asks the user to confirm:

*   `gitRemote`: `git remote get-url --all origin`, exactly as printed. A remote
    with embedded credentials is refused, not echoed or written.
*   `gitHost`: `github.com` is `github` and `gitlab.com` is `gitlab`; asked when
    the host is anything else (self-hosted or an SSH alias).
*   `defaultBranch`: `git symbolic-ref refs/remotes/origin/HEAD`; asked when unset.
*   Email: suggested from `git config user.email` and flagged, because the
    Atlassian account email is often different.

It then asks for `jiraSite` (a pasted URL is reduced to a bare host in the
script), `projectKey` (uppercased), `testCommand`, and optionally
`setupCommand`. It asks whether to build feature tickets (default no) and, if
so, for `featureTypes` and optionally `criteriaField`. Each term (worktree, protected paths, guard, draft PR/MR) gets
a one-line definition where it first appears. Validation errors list every
field at once with the value, the rule and the fix. Setup says that a passing
`validateConfig` does not mean Jira works.

Write order, so a token file never exists unignored: `.gitignore`, then confirm
with `git check-ignore`, then `.t2pr.json`, then `settings.local.json`.

| File | Rule |
| --- | --- |
| `.gitignore` | Append only missing entries. Keep CRLF and a missing final newline. Create if absent. An entry is missing when no line of the file equals it exactly; `git check-ignore` is used only to verify after writing, because it also honors global excludes. |
| `.t2pr.json` | Absent: create. Present: the upfront "Replace it?" confirmation applies. On yes, replace; keep optional fields the interview does not ask about (`bugTypes`, `stepsField`, `extraProtectedPaths`, `translationPaths`, `titleTemplate`, `featureTitleTemplate`, `prBody`), and `featureTypes` and `criteriaField` when the answers leave them out; list unknown fields that will be discarded before asking. |
| `.claude/settings.local.json` | Parse and change only `env.T2PR_JIRA_EMAIL`, `env.T2PR_JIRA_TOKEN` and `permissions.allow`. Keep every other key (`enabledPlugins` lives here). A real token is never replaced and never printed; to change it, the user edits the file by hand. A different email is kept, with a notice, unless the user confirms the change. Wrong-typed `env` or `permissions.allow`, or unparseable JSON: stop, write nothing. |
| Tracked files | If `.t2pr.json` or `settings.local.json` is tracked, ignore rules do nothing. Setup stops and tells the user to run `git rm --cached`. It does not run it. |

All writes go to a temp file under `.t2pr/tmp/` (confirmed ignored by
`git check-ignore` before writing), then rename into place (with a retry, since
renaming over an open file can fail on Windows). The temp file is deleted in a
`finally` block; if one remains after a failure, setup prints its path, never
its contents. Everything is validated first; any validation failure writes
nothing. A write failure can leave earlier files written; the summary lists
which were and were not. Before renaming `settings.local.json`, setup re-reads
it and aborts with exit 1 if its content changed since it was read, because
Claude Code also writes this file. Re-running with the same answers changes
nothing, and the final summary says created, updated or unchanged for each
file.

### Allow rules

Setup writes two `permissions.allow` entries, for `setupCommand` and
`testCommand`, written exactly as in `.t2pr.json` (decided by the author in the
brainstorm). Limits enforced in code, not in the prompt:

*   The user confirms each exact command string before it is used.
*   A rule is never written for a command the start guard would block. Setup
    uses the guard's own command parser (`blockedCommand` and `programName` in
    `scripts/guard.js`, which gain an export), so `git  push`, `git -C x push`,
    `git.exe push` and `bash -c '...'` are refused, as are shells and
    interpreters that run inline code (`bash -c`, `sh -c`, `node -e`, `eval`,
    `env -S`) and package runners (`npx`, `npm exec`, `pnpm dlx`, `yarn dlx`),
    also after a leading `NAME=value` or a program that runs another one, such
    as `env`.
*   A rule is skipped, with a printed reason, if the command contains `*`, `:*`,
    parentheses, a newline, `;`, `&&` or a pipe. `*` is a wildcard in permission
    syntax, and the start skill runs one command per call.

The risk that a command taken from repo files is pre-approved is covered under
Risks and Limits.

### Token handling and chat hygiene

*   Setup says before the interview, and again where the token would be asked,
    that the token must not be pasted into chat.
*   If the value of `T2PR_JIRA_TOKEN` from the environment appears in the
    answers, setup writes nothing and tells the user to revoke it.
*   Output from both scripts passes through the scrubber and the last-guard
    replacement now in `preflight.js`. Credentials print only as `set`,
    `missing` or `placeholder`.

### Session timing

`env` in `settings.local.json` is read when a session starts. Setup's last
message gives these four steps in order: create the token (scope
`read:jira-work`, with an expiry); paste it over the placeholder at the named
key in the named file; restart Claude Code; run `/t2pr:doctor`. Doctor's live
check uses the session environment, because that is what `start` will see. If the
file holds a real value that differs from the session, `live-jira` is
`skipped` and the only fix shown is: restart Claude Code.

## Risks and Limits

| Risk | Mitigation | Remaining gap |
| --- | --- | --- |
| A temp file holding a real token is left unignored | The temp file goes under `.t2pr/tmp/`, is confirmed ignored before writing, and is deleted in `finally`; a leftover is reported by path | A crash between write and delete leaves the file, in an ignored folder |
| Another writer changes `settings.local.json` during setup | Setup re-reads the file before the rename and aborts if it changed | A change between the re-read and the rename is not caught |
| The live-check endpoint is unverified | Results that depend on it print "not verified"; Order of work step 1 verifies it | Until then doctor cannot say the token has read access |
| `env` read only at session start is untested | Open Question and manual checklist; setup and doctor tell the user to restart | If the assumption is wrong, the restart is unnecessary but harmless |
| Windows rename failure | Retry up to 3 times, then print the leftover path | A file that stays locked still fails the write |
| An allow rule pre-approves a command taken from repo files | The user confirms the exact string; rules are built only from `.t2pr.json` values; setup refuses anything the guard would block, and shells or interpreters that run inline code | A command the guard does not recognize as harmful still runs without a prompt |
| A token is pasted into chat | Setup never writes or prints it and refuses answers that contain the environment token | The value is already in the transcript; the user must revoke it |

## Alternatives Considered

### Alternative A: Prompt-only slash commands; the model writes the files

*   **Pros**: No new scripts. Smallest amount of code to add.
*   **Cons**: The model hand-writes `.t2pr.json`, the file that decides what a
    run may do (test command, remote, protected paths), from text it read in the
    repo, which is open to prompt injection. Merging `settings.local.json` means
    reading it, which can put a real token in the transcript. Free-form edits
    cannot be unit-tested.
*   **Reason for Rejection**: Rejected by author: the writer must be a tested
    script, and the model must not read the settings file.

### Alternative B: Terminal-only setup script with prompts

*   **Pros**: Prompts run outside the model, so no value ever reaches the chat.
    No permission prompt for `.claude/` writes from a tool call.
*   **Cons**: The user leaves Claude Code to run it, a context switch they do not
    want.
*   **Reason for Rejection**: Rejected by author: the user wants a slash command
    with no context switch. It stays as the fallback if the `.claude/` write
    prompt turns out to spoil the flow (see Open Questions).

### Alternative C: Doctor as a new standalone script

*   **Pros**: No change to `preflight.js`. Doctor can evolve on its own.
*   **Cons**: Copies about 80 lines of `preflight.js` into a second file. The two
    copies drift, and preflight is a safety gate, so a drift there matters more.
*   **Reason for Rejection**: Rejected by author: one implementation of each
    check.

### Alternative D: Doctor as preflight with an optional KEY and a `--live` flag

*   **Pros**: Smaller than extracting `lib/checks.js`. Doctor is a thin wrapper.
*   **Cons**: Ties a read-only health report to the exit codes and output of a
    run gate that `skills/start/SKILL.md` depends on. Every doctor-only check
    (token state, allow rules, worktrees) has to be added into a script whose job
    is gating.
*   **Reason for Rejection**: Rejected by author: the extraction costs a refactor
    of a tested file, but keeps the two uses separate. This is the fallback if
    scope must shrink.

### Alternative E: Drop doctor; run preflight at the end of setup

*   **Pros**: One command fewer to build and document.
*   **Cons**: Covers first-time use only. It does not catch an expired or renewed
    token, which the docs make certain by requiring an expiry date. It also
    cannot tell the user to restart, because the session still has the old env.
*   **Reason for Rejection**: Rejected by author: doctor covers the whole life of
    the token. It ships after setup, so this alternative is partly reflected in
    the release order.

### Alternative F: Capture the token from the clipboard

*   **Pros**: The token reaches the settings file without passing through the
    model. It would also remove the manual paste.
*   **Cons**: OS-specific. A stale clipboard value can be stored as the token.
    It does not remove the need to restart.
*   **Reason for Rejection**: Rejected by author for the first release; may be
    revisited.

### Alternative G: Live check on `GET /rest/api/2/myself`

*   **Pros**: Needs no project key. Returns the account directly.
*   **Cons**: Likely outside the scopes of a `read:jira-work` token (some
    reviewers think it needs `read:jira-user`). Unverified.
*   **Reason for Rejection**: Rejected by author: the plan does not depend on it.
    The project-scoped search is tried first, and the real choice waits on the
    test with a real token.

### Alternative H: Setup does not write `permissions.allow`; it prints the lines

*   **Pros**: The commands come from repo files that an attacker could influence.
    An allow rule turns a poisoned command into a pre-approved one. Printing
    removes that path.
*   **Cons**: One more manual edit to a file the user is already editing, and a
    new place to make a typo. A missing rule shows up later as a permission
    prompt in the middle of a run.
*   **Reason for Rejection**: Rejected by author: setup writes the two rules
    after the user confirms the exact strings, with the limits in the Allow
    rules section. The security reviewer's concern is reduced, not removed.

### Alternative I: Doctor keeps `git fetch` in `loadConfig`, or `readConfig` is split out

*   **Pros**: Keeping the fetch needs no change to `config.js`. Splitting out a
    `readConfig` makes read-only the default for new callers.
*   **Cons**: Keeping the fetch makes doctor not read-only, and an offline user
    gets no useful report because the fetch fails first. A split adds a second
    exported function that callers must choose between.
*   **Reason for Rejection**: Rejected by author: the `{fetch: false}` option is
    the smaller diff and keeps one function.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Decisions fixed here

These are mechanical choices with one reasonable answer. They are stated so the
implementer does not have to make them.

*   `PLACEHOLDER_TOKEN` is the string `REPLACE_WITH_YOUR_JIRA_API_TOKEN`. It
    contains no characters that need JSON escaping, and it is compared by exact
    match, so no real token equals it.
*   Answers reach `setup.js` as one JSON object on stdin. `realDeps()` gains
    `readStdin() -> string`. Tests supply it through `fakeDeps`.
*   `setup.js` has three modes: `--inspect` (read-only; prints a JSON object of
    derived git values and the state of each file, with no secret values),
    `--plan` (validates the answers and prints what would change), and the
    default (plan, then write). The skill calls `--inspect` first, interviews,
    then calls the default mode. The skill never calls `--plan` itself except to
    show the user the diff when `.t2pr.json` already exists.
*   Setup exit codes: 0 done or nothing to change, 2 refused or invalid input
    (nothing written), 1 an I/O error during the write phase. Validation happens before any
    write, but writes are not atomic across files: files written before the
    failing step stay, and the output lists which files were written and which
    were not.
*   Doctor exit codes: 0 no failures, 2 at least one failure, 3 no failures but
    at least one check "could not check" (network, 429, 5xx).
*   `.gitignore` entries added by setup: `.t2pr.json`, `.t2pr/`,
    `.claude/settings.local.json`.
*   The two new skill files use `disable-model-invocation: true` and no `hooks:`
    block. This is deliberate: neither command pushes anything.
*   The plugin manifest (`.claude-plugin/plugin.json`) is not changed. Skills are
    discovered from `skills/`. The version number is left to the release.

### Target Files to Create/Modify

#### 1. `scripts/lib/config.js` (Modify)

*   **Type / Scope**: Shared library.
*   **Proposed Changes**:
    *   Export `PLACEHOLDER_TOKEN`, `CONFIG_FILE`, `SETTINGS_FILE`
        (`.claude/settings.local.json`), `IGNORE_ENTRIES` (the three entries
        above), `redact`, `oneLine` (the `config.js` version, which calls
        `redact`; setup, doctor and preflight use it, and `publish.js` is left
        alone), `mainCheckout`, and `canonical(folder)` (moved from
        `preflight.js` unchanged).
    *   `loadConfig(deps, { fetch = true } = {})`: skip the `git fetch origin`
        call when `fetch` is `false`. Nothing else changes.
    *   `realDeps()` adds `readStdin`, a synchronous read of file descriptor 0
        as UTF-8 and strips a leading BOM with a separate pure function, `stripBom`,
        which tests call directly.
    *   Update the header comment (it documents each export) for every item
        above.

#### 2. `scripts/lib/jira.js` (Create)

*   **Type / Scope**: Shared library, moved out of `jira-fetch.js`.
*   **Proposed Changes**:
    *   `scrubber(env)` and `getJson(deps, url, headers, what)`, moved out of
        `jira-fetch.js`, and a new `cloudIdFor(deps, site)` extracted from
        `jira-fetch.js` lines 108-118, keeping the cloudId regex and the exit-6
        message (`unreadable response (no cloudId)`). Messages stay the same; only
        the thrown error type changes.
    *   `getJson` throws a `JiraFailure(kind, status, message)`, where `kind` is
        one of `redirect`, `refused`, `unavailable`, `network`, `unreadable`, and
        `status` is the HTTP status when there is one. `jira-fetch.js` maps
        `refused` and `redirect` to exit 3 and the others to exit 6, exactly as
        today. Messages stay the same, so `test/jira-fetch.test.js` should keep passing; run
        the suite to confirm.
    *   `liveCheckPath(projectKey)`: the one named function that builds the full
        path for doctor's authenticated request. First value:
        `/rest/api/2/search/jql?jql=project="<KEY>"&maxResults=1&fields=key`. Changed
        to the verified endpoint after the first step in Order of work. Writing
        file 2 waits for that step.
    *   `liveCheck(deps, config, email, token) -> { outcome, detail }`, where
        `outcome` is one of the rows below. One request after the cloudId lookup,
        no retry, no redirect following. It never returns a response body.

        | Outcome | Check status | Exit contribution | Detail |
        | --- | --- | --- | --- |
        | `ok` | ok | 0 | token authenticates |
        | `bad-credentials` (401) | fail | 2 | email or token is wrong |
        | `no-permission` (403) | warn | 0 | not verified: scope or permission |
        | `wrong-site` (404 on `tenant_info`) | fail | 2 | `jiraSite` is wrong |
        | `query-rejected` (any other 400 on the search) | warn | 3 | not verified: Jira rejected the query |
        | `project-not-found` (400 whose body says the project is unknown) | fail | 2 | project `<KEY>` does not exist or is not visible to this account |
        | `project-not-visible` (404 on the search) | warn | 0 | not verified: project not visible or endpoint moved |
        | `could-not-check` (429, 5xx, timeout, network error) | warn | 3 | could not check |

#### 3. `scripts/lib/checks.js` (Create)

*   **Type / Scope**: Shared library of named checks.
*   **Proposed Changes**:
    *   Each check takes `(ctx)` and returns `{ id, status, detail, fix }`. `ctx`
        holds `deps`, a cache for git results (root, config), and the results of
        earlier checks, so that a dependent check can return `skipped`.
    *   Checks, with ids: `git`, `repo-root`, `config` (all validation failures at
        once), `origin`, `gh` (GitHub only), `ignore-config`, `ignore-runs`,
        `ignore-settings`, `tracked` (the config or settings file is committed),
        `email`, `token` (set, not the placeholder), `key-argument`, `key-prefix` (skipped
        in doctor, which has no KEY), `node-version`, `token-state` (file against session),
        `allow-rules`, `push-rule`, `worktrees`, `live-jira`.
    *   Two exported lists. `GATING` (the checks preflight runs) is an explicit
        array whose order and skipped labels are copied from `preflight.js`
        (credentials, git, config, ignore probes, origin, key prefix, gh); each
        entry carries its existing label. The argument-count check keeps its
        current place and gets the id `key-argument`. `ALL` is the checks doctor
        runs.
    *   `token-state` reads `.claude/settings.local.json` inside the script and
        compares with `===`. It returns one of `placeholder`, `differs`, `match`,
        `unset`, and never includes either value in `detail`.
    *   `allow-rules` looks in `permissions.allow` of the local, shared project
        and user settings for an exact rule for the `setupCommand` and
        `testCommand` in `.t2pr.json`, written as they appear. A missing rule is
        a warning that says the rule is optional. It names the field and never
        quotes the command, which could hold a credential.
        It uses the same predicate as setup; a command that setup would skip is
        reported as a warning, `<name> <reason>, so setup did not add an allow rule
        for it`, and its fix is to use a single command or accept the prompt.
        A command the start guard would block is a failure instead, and its fix
        is to change the command: the guard denies it without a prompt. Only the
        Bash reading counts as blocked; a match only when read as PowerShell is a
        warning.
    *   `push-rule` looks for a `git push` rule in the same three settings files
        and names each file that has one.

#### 4. `scripts/preflight.js` (Modify)

*   **Type / Scope**: Run gate.
*   **Proposed Changes**: Replace the inline checks with the `GATING` list from
    `lib/checks.js`. Exit codes (0 and 2), failure order and skipped labels stay
    identical. Edit the credential loop at `preflight.js` 71-75: a value equal to
    `PLACEHOLDER_TOKEN` is reported as `T2PR_JIRA_TOKEN is still the setup
    placeholder (replace it, then start a new session)`, and prints
    `placeholder` instead of `set`. When preflight fails, add one line at the end
    of stderr: `Run /t2pr:doctor for a full report.` Keep the last-guard
    replacement of credential values.

#### 5. `scripts/jira-fetch.js` (Modify)

*   **Type / Scope**: Ticket reader.
*   **Proposed Changes**: Import `scrubber`, `getJson` and `cloudIdFor` from
    `lib/jira.js` and delete the local copies. In `credentials()`, a token equal
    to `PLACEHOLDER_TOKEN` throws `Failure(2, ...)` before any request. Exit
    codes 0, 2, 3, 4, 5 and 6 and all messages stay as they are.

#### 5a. `scripts/guard.js` (Modify)

*   **Type / Scope**: Run-time guard hook.
*   **Proposed Changes**: Export the two functions that parse a command and decide
    whether to block it (`blockedCommand` and `programName` at the time of the
    review; confirm the names in the file) next to `run`, so that `setup.js` can
    refuse any command the guard would block. No change to guard behavior. The
    existing guard tests keep passing unchanged.

#### 6. `scripts/setup.js` (Create)

*   **Type / Scope**: Node script, `run(argv, deps)` with `module.exports = { run }`.
*   **Proposed Changes**:
    *   **`--inspect`**: stops with exit 2 and one message if any of these hold: not
        a git repo, no `origin`, `deps.cwd` is not the repository root, or the
        folder is a linked worktree (`canonical(mainCheckout(deps))` differs from
        `canonical(cwd)`). It parses an existing `.t2pr.json` as raw JSON
        (stripping a BOM), because `validateConfig` rejects unknown fields.
        Otherwise prints one JSON object: derived
        `gitRemote` (credentials refused, not echoed), `gitHost`, `defaultBranch`
        (null when unset), `emailSuggestion`, `existing` (for `.t2pr.json`:
        absent, valid, or invalid with the failures; for `settings.local.json`:
        absent, unparseable, or present with `hasEmail`, `tokenState` of
        `placeholder`, `differs`, `match` or `unset`, and the other top-level keys by name),
        `tracked` (list of tracked files among the two), `unknownFields`, and the
        names of optional fields that a replace would keep.
    *   **Answers object**: `jiraSite`, `projectKey`, `testCommand`,
        `setupCommand` (optional), `featureTypes` and `criteriaField` (optional;
        absent keeps the existing value, `[]` or `""` removes it), `gitRemote`,
        `gitHost`, `defaultBranch`,
        `email`, `confirmEmailChange` (boolean), `replaceExisting` (boolean),
        `allowSetupCommand` and `allowTestCommand` (booleans; setup builds each
        rule from the merged `.t2pr.json` value, never from the answers).
    *   **Validation** (nothing written on any failure; all failures listed
        together): `jiraSite` reduced to a bare host (parsed with `new URL`,
        adding `https://` when there is no scheme; the host is lowercased;
        userinfo is rejected); `projectKey` uppercased; the merged object passes
        `validateConfig`; an allow flag for a command that is not set is an
        error; the answers do not contain the trimmed, non-empty value of
        `T2PR_JIRA_TOKEN` from the environment, and if they do the message says
        to revoke it and the value is not printed.
    *   **Refusals**: a tracked `.t2pr.json` or `settings.local.json` (message
        with the exact `git rm --cached` command for the user to run); an
        existing config with `replaceExisting` false; unparseable
        `settings.local.json`; a remote with embedded credentials (a
        `scheme://` URL whose userinfo contains a `:`; `git@host:path` and
        `ssh://git@host/...` are accepted). Tracked files are found with
        `git ls-files --error-unmatch -- <path>`.
    *   **Allow rules**: for each allow flag set to true, take the command from
        the merged `.t2pr.json` value and skip it with a printed reason if the
        guard's `blockedCommand` blocks it, or if it contains `*`, `:*`, `(`,
        `)`, a newline, `;`, `&&`, `|`, `&`, `>`, `<`, a backtick or `$`;
        otherwise write `Bash(<command>)` into `permissions.allow` if not already
        there. Never remove or reorder existing entries.
    *   **Write order**: `.gitignore` (append missing entries, preserving CRLF
        and the lack of a final newline; the decision of what is missing is made
        by exact line match against the file, since `git check-ignore` also
        honors global excludes), then run `git check-ignore` on all three paths
        and on `.t2pr/tmp/` and stop if any is not ignored, then `.t2pr.json`, then
        `settings.local.json`.
    *   **Settings merge**: parse (stripping a BOM), set `env.T2PR_JIRA_EMAIL`,
        set `env.T2PR_JIRA_TOKEN` to `PLACEHOLDER_TOKEN` only when it is unset or
        already the placeholder, add allow rules, keep everything else including
        key order. A different existing email is kept and a notice is printed,
        unless the answers have `email` set and `confirmEmailChange` is true. If
        `env` or `permissions.allow` exists with the wrong type, setup stops
        with exit 2 and writes nothing.
    *   **File writing**: write UTF-8 without BOM to a temp file under
        `.t2pr/tmp/`, then rename it into place, retrying the rename up to 3
        times with a short wait on `EPERM` or `EBUSY` (Windows). Delete the temp
        file in a `finally` block and report any leftover by path. Create
        `.claude/` and `.t2pr/tmp/` if absent. Use `path.join` and no shell
        redirection. JSON is `JSON.stringify(obj, null, 2)` plus `\n`; absent
        optional fields are omitted, never written as `null`; "unchanged" means
        byte-equal to the current file.
    *   **Output**: per file, `created`, `updated` or `unchanged`; the allow rules
        written and skipped, by field name because a command could hold a
        credential; then the four ordered steps from the Technical Plan,
        ending with `Next: replace the token, restart Claude Code, run
        /t2pr:doctor`. All output passes through `oneLine`/`redact`.
    *   `deps.exec` for every git call; no `child_process` use directly.

#### 7. `scripts/doctor.js` (Create)

*   **Type / Scope**: Node script, `run(argv, deps)`.
*   **Proposed Changes**: Takes no arguments (one optional `--no-network` flag
    that skips `live-jira` and `gh`, for offline use). Prints a header line stating that
    doctor changes nothing and does not run `setupCommand` or `testCommand`;
    a count line; one line per check as `[ok|fail|warn|skipped] <id>: <detail>`
    with a second indented line `fix: <text>` for failures and warnings; and a
    last line `Setup looks ready for /t2pr:start` (printed only when no check is
    `fail` and none is "could not check"; `warn` lines do not block) or
    `<N> problem(s)`, where N counts `fail` results. `run` is async and tests
    await it. In doctor, `key-prefix` is `skipped` (detail "no key given") and
    `ignore-runs` probes the literal path `.t2pr/runs/KEY/report.md` (the run
    folder of [t2pr-start-interactive.md](t2pr-start-interactive.md)), as
    `preflight.js` does. Each check's `fix` text is part of its definition in `checks.js`.
    Runs `ALL` from
    `lib/checks.js`, with `loadConfig(deps, { fetch: false })`. Exit codes as
    in Decisions fixed here. Same last-guard credential replacement as
    preflight. Uses no Write or Edit and no `git` command that changes state.

#### 8. `skills/setup/SKILL.md` (Create)

*   **Type / Scope**: Skill (slash command `/t2pr:setup`).
*   **Proposed Changes**: Frontmatter: `name: setup`, a description saying only
    the user starts it, `disable-model-invocation: true`, `allowed-tools`
    limited to `Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.js" *)`,
    `Bash(node --version)` and read-only git (`git rev-parse *`, `git remote
    get-url *`, `git config user.email`, `git symbolic-ref --short
    refs/remotes/origin/HEAD`). No `Write` and no `Edit`. The skill file carries
    exactly these `allowed-tools` strings. Body: the privacy statement first; run `--inspect`; if config
    exists ask "Already configured. Replace it?" and list unknown fields; ask
    the interview questions one at a time with one-line definitions; confirm
    the exact allow-rule strings; pass the answers on stdin; print the script's
    output and the four ordered steps. Instructs: do not read
    `settings.local.json`; do not ask for or accept a token; if the user pastes
    one, do not repeat it and tell them to revoke it.

#### 9. `skills/doctor/SKILL.md` (Create)

*   **Type / Scope**: Skill (slash command `/t2pr:doctor`).
*   **Proposed Changes**: Same frontmatter pattern; `allowed-tools` is only
    `Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/doctor.js")` and `Bash(node
    --version)`. Body: run the script, show its output as printed, and for each
    failure repeat its `fix` line. No Write or Edit. Says read-only in the first
    line.

#### 10. `skills/start/SKILL.md` (Modify)

*   **Type / Scope**: Skill text.
*   **Proposed Changes**: Line 72: change "Never create or edit `.t2pr.json`" to
    say that a start run never creates or edits it, and that `/t2pr:setup`, typed
    by the user, is the only writer. Where the skill tells the user preflight
    failed, add a pointer to `/t2pr:doctor`. `allowed-tools` and the `hooks`
    block do not change.

#### 11. `test/helpers.js` (Modify)

*   **Type / Scope**: Test support.
*   **Proposed Changes**: `fakeJira` gains a route for the live-check path with
    options `search: response|Error|function` that default to 200 with
    `{ issues: [] }` when the Authorization header matches, 401 when it does not.
    Unknown addresses still return 404. `fakeDeps` gains `stdin` (string, default
    empty) and wires `readStdin`. Update the header comment. Reuse `ENV.T2PR_JIRA_TOKEN` and `repo.write` for the
    "no secret in output" assertions instead of adding `fakeToken` and
    `settingsFile`. The fresh-repo setup case uses `createRepo` with
    `{ config: null, files: { '.gitignore': '' } }`. The `fakeJira` route
    matches the path built by `liveCheckPath`, so it survives the endpoint
    change.

#### 12. `test/setup.test.js` (Create)

*   **Type / Scope**: Unit tests using `createRepo`, `fakeDeps`.
*   **Proposed Changes**: Set `core.excludesFile` to a missing file, as
    `preflight.test.js` does. Cases: fresh repo writes the three files in the
    right order (assert by a `git check-ignore` spy); answers rejected by
    `validateConfig` write nothing; existing `.t2pr.json` without
    `replaceExisting` writes nothing; replace keeps optional fields and lists
    dropped unknown fields; settings with unrelated keys keep them; unparseable
    settings writes nothing; real token is never replaced and never printed;
    different email needs explicit confirmation; CRLF `.gitignore` stays CRLF and
    a missing final newline stays missing; tracked config or settings is refused
    with the `git rm --cached` hint; remote with credentials is refused and not
    echoed; allow rules: `git push`, `*`, `;`, `&&`, a pipe and a newline are each
    skipped, a clean command is written once; second run reports all files
    `unchanged`; an answer that contains the environment token is refused and not echoed; `--inspect`
    prints no token value; running from a subfolder or a linked worktree is
    refused. Round trip: what setup writes is reported as `placeholder` by the
    `token` check. Also: `--plan` writes nothing; an absent `.gitignore` is
    created; absent optional fields are omitted, not written as `null`; an
    scp-style SSH remote is accepted; `jiraSite` given as a bare host, as a URL
    with a path and as a URL with a port; empty or invalid stdin exits 2;
    wrong-typed `env` or `permissions.allow` writes nothing; an allow flag for
    an unset command is refused; an existing different email is kept unless
    `confirmEmailChange` is true; a leftover temp file is reported by path and
    never by content; a settings file that changes between read and rename
    aborts with exit 1.

#### 13. `test/doctor.test.js` (Create)

*   **Type / Scope**: Unit tests.
*   **Proposed Changes**: Every failing check is reported in one run, in order,
    without stopping at the first. Placeholder token: no request is made
    (`request.calls` is empty). Each live outcome from the table in the
    Technical Plan maps to the right line and exit code, including exit 3 for
    "could not check" only. `token-state` for `placeholder`, `differs`, `match`,
    `unset`, and none of them prints a value; `token-state` when the settings file
    is absent; a warn-only run prints the "Setup looks ready" line and exits 0;
    `key-prefix` is `skipped` with "no key given"; `live-jira` is `skipped` with
    the restart fix when the file token differs from the session. No `git fetch` is called. Working
    tree and refs are identical before and after (compare `git status` and
    `git for-each-ref`). With `--no-network`, `live-jira` is `skipped`. Output
    never contains the email-and-token Basic header or the token.

#### 14. `test/checks.test.js` (Create)

*   **Type / Scope**: Unit tests for `lib/checks.js`.
*   **Proposed Changes**: One case per check id for its `ok`, `fail` and
    `skipped` status, and a test that `GATING` is a subset of `ALL` in
    preflight's original order.

#### 15. `test/config.test.js`, `test/preflight.test.js`, `test/jira-fetch.test.js` (Modify)

*   **Type / Scope**: Existing tests.
*   **Proposed Changes**: `config.test.js`: `loadConfig` with `fetch: false`
    issues no `fetch` call (extend the exact-calls assertion at `config.test.js`
    157-159); the new exports exist; `stripBom` strips a BOM.
    `preflight.test.js`: placeholder token fails with the new message and prints
    `placeholder`; the `/t2pr:doctor` hint line appears on failure; every
    existing case passes without edits to its expectations. `jira-fetch.test.js`:
    a placeholder token exits 2 with no request. A passing existing suite is
    evidence that the covered behavior is unchanged by the extraction in steps 2
    to 5.

#### 16. `docs/start-setup.md` (Modify)

*   **Type / Scope**: User documentation.
*   **Proposed Changes**: Reshape to: Requirements, risks, install the plugin,
    run `/t2pr:setup`, create the token and paste it over the placeholder,
    restart and run `/t2pr:doctor`, run `/t2pr:start`. Keep the six manual steps
    as a "Manual setup (reference)" section and keep the field table once, there.
    Replace `paste-the-token-here` with `REPLACE_WITH_YOUR_JIRA_API_TOKEN`. Add
    to the manual checklist: permission prompts for `.claude/` writes from
    `setup.js`, whether the `allowed-tools` patterns permit the heredoc form of
    the setup call, the restart flow (including whether `env` is read only at
    session start), whether `disable-model-invocation` stops the model starting
    the commands, and doctor against a real scoped token.
    Record the live-check endpoint result under "Not yet verified".

#### 17. `docs/designs/t2pr-setup-doctor.md` (Create)

*   **Type / Scope**: Design document (this document, finalized).
*   **Proposed Changes**: Written at finalization from `design_draft.md`. It
    states only the delta from `t2pr-start.md`.

#### 18. `docs/designs/t2pr-start.md` (Modify)

*   **Type / Scope**: Existing design.
*   **Proposed Changes**: Add `setup.js`, `doctor.js`, `lib/checks.js`,
    `lib/jira.js` and the two skills to the Components table. Reword "never edit
    `.t2pr.json`" to say it applies to a start run. Point to the new design for
    the details. Do not copy the field table; link to `FIELDS` in `config.js` and
    the one table in `docs/start-setup.md`.

#### 19. `README.md` and `EGM.md` (Modify)

*   **Type / Scope**: Overview documents.
*   **Proposed Changes**: `README.md`: add `setup` and `doctor` rows to the
    skills table; change "Except for `start`" and "Every skill except `start`" to
    include them; add the one-line roles (setup writes files, doctor answers "is
    it working", start does the work). `EGM.md`: add both skills to the skill
    table and to the side-effect table (setup writes three local files and reads
    git; doctor reads local files and makes two requests to Atlassian and, on a GitHub project, one to GitHub, and
    writes nothing); note that neither registers the guard hook; update the script and
    test lists.

### Files not changed

`scripts/publish.js`, `.claude-plugin/plugin.json`,
`.claude-plugin/marketplace.json`, `.mcp.json`, `CONNECTORS.md` and all other
skills. Setup and doctor push nothing, so the guard needs no new rule. A user who
runs setup after `start` in the same session still has the guard active; setup's
output says to start a new session.

### Order of work

1.  **Verify the live-check endpoint** with a real scoped token (`read:jira-work`).
    Try the search path and `/search/jql`. Record the result in
    `docs/start-setup.md` and set the path in `liveCheckPath`. Until then, doctor's
    message for an unclear 403 reads "not verified".
2.  **Refactor with existing tests green**: files 1, 2, 3 and 5a, the extraction in
    4 and 5, and the changes to 15 that do not depend on new behavior.
3.  **Placeholder rejection** in `preflight.js` and `jira-fetch.js` (files 4, 5,
    15). This protects `start` before either new command exists.
3a. **Verify the premises setup depends on**: whether `disable-model-invocation`
    stops the model starting a skill, whether Claude Code prompts when a script
    writes `.claude/settings.local.json`, whether the `allowed-tools` patterns
    permit the heredoc call, and whether `env` is read only at session start.
    Record the results in `docs/start-setup.md`. If the prompt spoils the flow,
    Alternative B (terminal-only setup) is the fallback.
4.  **Setup**: files 6, 8, 11 (stdin), 12, then the `setup` parts of 16 and 19.
5.  **Doctor**: files 7, 9, 13, 14, then the `doctor` parts of 11, 16 and 19.
6.  **Docs**: files 17 and 18, and the remaining edits to 10, 16 and 19.

If scope must shrink, ship steps 3 and 4 first. Doctor can follow.

### Verification Plan

*   **Compilation/Build**: None. The repo has no build step and no
    `package.json`; scripts use the standard library only.
*   **Unit Tests**: `node --test` from the repository root. Every test file
    passes, including the unchanged expectations in `preflight.test.js` and
    `jira-fetch.test.js`.
*   **Static Analysis & Linting**: None configured. Do not add a linter in this
    change.
*   **Test Coverage Requirement**: Each case listed for files 12 to 15 exists.
    No percentage target, since the repo does not measure coverage.
*   **E2E/Integration**: The manual checklist in `docs/start-setup.md`, on a
    throwaway repo and a test Jira project: setup from a clean repo; re-run on a
    configured repo; doctor with the placeholder; doctor after pasting a real
    token and restarting; an expired token; a `Write` prompt for `.claude/`
    appears or not; the heredoc call matches `allowed-tools`; `/t2pr:setup` is
    not started by a mention of it in a ticket.

--------------------------------------------------------------------------------

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*
