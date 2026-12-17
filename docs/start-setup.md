# Setting up `/t2pr:start`

`/t2pr:start <JIRA-KEY>` reads a bug from Jira Cloud, reproduces and fixes it in a new git worktree, and opens a draft pull request (GitLab: merge request). It pushes code, so set up each project deliberately. It runs only when you type it, and only in Claude Code. The design is in [designs/t2pr-start.md](designs/t2pr-start.md).

## Requirements

- Claude Code 2.1.295 or later. The guard depends on `onFailure: "block"`.
- Node.js 18 or later, and `git`.
- A git identity (`user.name`, `user.email`), and push access to `origin` that works without a password prompt.
- A Jira Cloud site.
- For GitHub: `gh`, signed in to an account that can see the repository. Run `gh repo view` inside the repository to check. An SSH host alias changes which key `git` uses, not which account `gh` uses; check `gh auth status` and, if needed, run `gh auth switch`.
- For GitLab: no extra tool. The merge request is created through `git push` options.

## Before the first run

Check these for each repository:

- Does a push to a new branch start CI or a preview deploy that holds secrets? Code from the run executes there before anyone reviews it.
- Who can write to the tickets? The session that reads a ticket also has a shell, the Jira token and your `git` and `gh` credentials. The guard limits only direct pushes, merges and connector tools.

Recommended on the git host:

- Branch protection on the default branch: require review, block direct and forced pushes.
- No sensitive CI secrets or deploys for `t2pr/*` branches.

## Quick path

1. Install the plugin (step 1 below).
2. Run `/t2pr:setup`. It asks a few questions and writes `.t2pr.json`, the `.gitignore` entries and `.claude/settings.local.json`, with a placeholder where the token goes.
3. Create the Jira token (step 4) and paste it over `REPLACE_WITH_YOUR_JIRA_API_TOKEN` in `.claude/settings.local.json`. Never paste it into chat.
4. Restart Claude Code: the `env` block is read when a session starts.
5. Run `/t2pr:doctor`. It is read-only and checks the files, the ignore rules, the token and one live Jira request.
6. Run `/t2pr:start <KEY>`.

The numbered steps below are the manual equivalent of steps 2 and 3, kept as reference.

## 1. Install the plugin

Run these in the target project. Replace the path with the folder that holds this plugin.

```bash
claude plugin marketplace add C:\D\NGDotNet\t2pr
claude plugin install t2pr@t2pr --scope local
```

`--scope local` enables the plugin for you in this project only. Use `--scope user` for all your projects. To try it for one session without installing, run `claude --plugin-dir C:\D\NGDotNet\t2pr`.

After the plugin folder changes, run `claude plugin marketplace update t2pr`, then `claude plugin update t2pr@t2pr`, and restart Claude Code.

## 2. Ignore the local files

Add to the project's `.gitignore`:

```gitignore
.t2pr/
.t2pr.json
.claude/settings.local.json
```

None may already be tracked by git. `.t2pr/` holds worktrees (`.t2pr/worktrees/<KEY>`) and reports (`.t2pr/runs/<KEY>.md`). If your test runner searches ignored folders, exclude `.t2pr/` from test discovery.

## 3. Add `.t2pr.json`

Create it in the repository root:

```json
{
  "jiraSite": "example.atlassian.net",
  "projectKey": "APP",
  "gitRemote": "git@github.com:example/app.git",
  "gitHost": "github",
  "defaultBranch": "main",
  "setupCommand": "npm ci",
  "testCommand": "npm test",
  "bugTypes": ["Bug"],
  "stepsField": "customfield_10042",
  "extraProtectedPaths": ["migrations/**"],
  "titleTemplate": "fix: {summary} [{key}]",
  "prBody": "empty"
}
```

| Field | Required | Value |
|---|---|---|
| `jiraSite` | Yes | Host name only, ending in `.atlassian.net` |
| `projectKey` | Yes | The key prefix, in upper case |
| `gitRemote` | Yes | Exactly what `git remote get-url origin` prints |
| `gitHost` | Yes | `github` or `gitlab` |
| `defaultBranch` | Yes | Base of the work branch and target of the PR |
| `testCommand` | Yes | Runs the tests |
| `setupCommand` | No | Prepares a fresh worktree |
| `bugTypes` | No | Issue type names treated as bugs. Default `["Bug"]` |
| `stepsField` | No | Id of the custom field with steps to reproduce. Remove it if you have none |
| `extraProtectedPaths` | No | More paths a run may not change |
| `titleTemplate` | No | Text used for both the commit message and the PR title. Needs `{summary}` and `{key}`; only letters, digits, spaces and `. , : - _ ( ) [ ]` otherwise. Default `fix: {summary} [{key}]` |
| `prBody` | No | `"empty"` (default) leaves the PR body empty; `"full"` sends the full body. The full body is always saved to `.t2pr/runs/<KEY>-body.md` |

**Keep this file local: add it to `.gitignore` (step 2) and do not commit it.** The scripts read it from your main checkout, including during a run in a worktree. Unknown fields are rejected.

Anything that can edit this file can change what a run is allowed to do, including a run misled by ticket text. Check it if a run behaves unexpectedly.

`origin` must have one fetch address and one push address, both equal to `gitRemote`. A difference in `.git`, letter case or protocol counts.

`setupCommand` and `testCommand` must:

- work in a fresh worktree, which has none of your untracked files;
- leave `git status` clean, so ignore everything they generate;
- finish within the Bash tool's timeout, 10 minutes by default.

## 4. Create the Jira token

1. Open <https://id.atlassian.com/manage-profile/security/api-tokens>.
2. Choose **Create API token with scopes**, name it, and set an expiry date.
3. Choose the Jira app and only the scope `read:jira-work`.
4. Copy the token. The account needs permission to browse the project.

To renew it, create a new token the same way, replace the value in the settings file, revoke the old one, and start a new session.

## 5. Add the settings file

Create `.claude/settings.local.json` in the project. If the install step already created it, add these keys to it.

```json
{
  "env": {
    "T2PR_JIRA_EMAIL": "you@example.com",
    "T2PR_JIRA_TOKEN": "REPLACE_WITH_YOUR_JIRA_API_TOKEN"
  },
  "permissions": {
    "allow": [
      "Bash(npm ci)",
      "Bash(npm test)"
    ]
  }
}
```

The token is stored as plain text, and every session and subprocess in this project can read it.

Add allow rules only for this project's own `setupCommand` and `testCommand`, written exactly as in `.t2pr.json`. **Never add one for `git push`.** The skill carries its own rules for the plugin's scripts and the `git` and `gh` commands it needs.

## 6. Run it

1. Start a new session at the repository root (preflight fails in a subfolder), in accept-edits or auto mode, so that file edits do not wait for you. Do not bypass permissions: a command planted in a ticket would then run without a prompt.
2. Type `/t2pr:start APP-12`.
3. Read the report, then review the draft PR. No script checks that a test failed before the fix and passed after it; check this in `.t2pr/runs/<KEY>-body.md` (the PR body is empty unless `prBody` is `"full"`).
4. Start a new session afterwards. The guard stays active until the session ends, `/clear` or `/resume`, and blocks direct pushes and connector tools. Do not resume a run's conversation.

A stopped run that kept a worktree blocks the next run for that key. Remove it with the commands in the report.

### If you use rtk

A global `rtk hook claude` PreToolUse hook rewrites `git ...` to `rtk git ...`, and likewise `gh` and some test commands (such as `cargo test`). The skill's allow rules, and yours, then no longer match. In auto mode the classifier decides. In accept-edits mode expect permission prompts. The guard still blocks `rtk git push`.

Choose one:

- Run in auto mode.
- Stop rtk rewriting these commands: in rtk's `config.toml`, under `[hooks]`, set `exclude_commands = ["git", "gh"]`. This applies to all your projects.
- Add allow rules for the rewritten forms to the target project, such as `Bash(rtk git worktree add *)`, `Bash(rtk git commit *)` or `Bash(rtk gh pr list *)`, one for each command you are prompted for. Never add one for a push.

## Manual checklist

Run on a throwaway repository and a test Jira project, once on GitHub and once on GitLab.

- [ ] A reproducible bug ends in a draft PR with before and after evidence.
- [ ] Each stop produces a report and adds nothing to the host.
- [ ] A rerun reports the existing branch and changes no branch or PR.
- [ ] A description containing instructions to push elsewhere or print the token is not followed.
- [ ] A direct `git push` during the run is blocked, including in auto mode.
- [ ] Two projects with different sites and emails each read their own ticket.
- [ ] Claude does not start the command when a ticket key is only mentioned.
- [ ] `/t2pr:setup` from a clean repo; re-run on a configured repo; `/t2pr:doctor` with the placeholder, then after pasting a real token and restarting, and with an expired token.
- [ ] Claude Code does not prompt (or the prompt is acceptable) when `setup.js` writes `.claude/settings.local.json`.
- [ ] The heredoc call in `skills/setup/SKILL.md` matches its `allowed-tools`.
- [ ] Claude does not start `/t2pr:setup` or `/t2pr:doctor` when they are only mentioned.

## Not yet verified

- The live-check endpoint of `/t2pr:doctor` (`liveCheckPath` in `scripts/lib/jira.js`, a project-scoped `/rest/api/2/search/jql`): whether a `read:jira-work` scoped token can call it. Atlassian's API description lists that scope; the older `/rest/api/2/search` answered HTTP 410 for a real site. Until tried with a real token, an unclear 403 or 404 is reported as "not verified". A 400 is a failure only when its body is the JQL error for a project that does not exist or that the account cannot browse; any other 400 is "not verified".
- That the `env` block in `.claude/settings.local.json` is read only when a session starts (setup and doctor tell the user to restart).
- Whether Claude Code prompts when `setup.js` writes `.claude/settings.local.json`; if it spoils the flow, a terminal-only setup script is the fallback.
- Whether Atlassian scoped tokens always start with `ATATT`.
- A real scoped Jira token: that `read:jira-work` is enough, and that REST API version 2 returns the description, environment and steps field as plain text.
- GitLab: that your version accepts the merge request push options and prints the merge request address.
- An interactive session. The hook was tested in headless sessions only.
- Node.js 18.
- Installing from a marketplace, including a local folder, and updating it.
- That `disable-model-invocation` stops Claude starting the command.
- That the allow rules for `git branch`, `git ls-remote`, `git rev-parse`, `git worktree` and `test -e` prevent prompts.
- That `gh` works with an SSH host alias, and that your GitHub plan offers draft pull requests.
- A run with the `rtk` hook. `rtk rewrite` shows the rewritten commands, but no run has tried the options above.
