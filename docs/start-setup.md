# Setting up `/t2pr:start`

`/t2pr:start <JIRA-KEY>` reads a bug or, where you [turn it on](#feature-tickets), a feature ticket from Jira Cloud. It fixes the bug or builds the feature in a new git worktree, and opens a draft pull request (GitLab: merge request). It pushes code, so set up each project deliberately. It runs only when you type it, and only in Claude Code. The run asks you its open questions as it goes, and running the command again continues a ticket whose run stopped. The design is in [designs/t2pr-start.md](designs/t2pr-start.md), for features [designs/t2pr-start-features.md](designs/t2pr-start-features.md), and for questions, splits and continued runs [designs/t2pr-start-interactive.md](designs/t2pr-start-interactive.md).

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

None may already be tracked by git. `.t2pr/` holds worktrees (`.t2pr/worktrees/<KEY>`) and one run folder per ticket (`.t2pr/runs/<KEY>/`), described under [The run folder](#the-run-folder). If your test runner searches ignored folders, exclude `.t2pr/` from test discovery.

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
  "featureTypes": ["Story"],
  "stepsField": "customfield_10042",
  "criteriaField": "customfield_10050",
  "extraProtectedPaths": ["migrations/**"],
  "translationPaths": ["src/strings/*.ts"],
  "titleTemplate": "fix: {summary} [{key}]",
  "featureTitleTemplate": "feat: {summary} [{key}]",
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
| `featureTypes` | No | Issue type names treated as features. Without it, feature tickets stop. No name may also be in `bugTypes`. See [Feature tickets](#feature-tickets) |
| `stepsField` | No | Id of the custom field with steps to reproduce. Remove it if you have none |
| `criteriaField` | No | Id of the custom field with acceptance criteria, read in addition to the description. Remove it if you have none |
| `extraProtectedPaths` | No | More paths a run may not change |
| `translationPaths` | No | More path patterns of translation files, which do not count toward the size limit of a feature. See [Counting files](#counting-files). A pattern that matches every file, such as `**`, is refused |
| `titleTemplate` | No | Text used for both the commit message and the PR title. Needs `{summary}` and `{key}`; only letters, digits, spaces and `. , : - _ ( ) [ ]` otherwise. Default `fix: {summary} [{key}]` |
| `featureTitleTemplate` | No | The same, for feature tickets. Default `feat: {summary} [{key}]` |
| `prBody` | No | `"empty"` (default) leaves the PR body empty; `"full"` sends the full body. The full body is always saved to `.t2pr/runs/<KEY>/body.md` |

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

A wider scope is needed only to post questions on a ticket, for a bug or a feature, when you cannot answer them yourself and approve the post. It is optional: without it, the run prints the questions for you to paste. The narrowest scope that can add a comment has not been confirmed with a real token. `write:jira-work` is the likely one, and by its name it also allows editing issues. A project has one token, so bug runs in that project hold the wider scope too, and a session misled by ticket text could use it to change Jira. The account also needs permission to add comments. `/t2pr:doctor` does not check whether the token may comment, so a ready result does not show that posting works.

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
3. Read the report, then review the draft PR. No script checks that a test failed before the fix and passed after it; check this in `.t2pr/runs/<KEY>/body.md` (the PR body is empty unless `prBody` is `"full"`).
4. Start a new session afterwards. The guard stays active until the session ends, `/clear` or `/resume`, and blocks direct pushes and connector tools. Do not resume a run's conversation: `/resume` does not bring the guard back.

To continue a ticket whose run stopped, start a new session and run `/t2pr:start <KEY>` again. See [Continuing a ticket](#continuing-a-ticket).

### If you use rtk

A global `rtk hook claude` PreToolUse hook rewrites `git ...` to `rtk git ...`, and likewise `gh` and some test commands (such as `cargo test`). The skill's allow rules, and yours, then no longer match. In auto mode the classifier decides. In accept-edits mode expect permission prompts. The guard still blocks `rtk git push`.

Choose one:

- Run in auto mode.
- Stop rtk rewriting these commands: in rtk's `config.toml`, under `[hooks]`, set `exclude_commands = ["git", "gh"]`. This applies to all your projects.
- Add allow rules for the rewritten forms to the target project, such as `Bash(rtk git worktree add *)`, `Bash(rtk git commit *)` or `Bash(rtk gh pr list *)`, one for each command you are prompted for. Never add one for a push.

## Feature tickets

Off by default. `/t2pr:setup` asks whether to turn them on. To do it by hand, set `featureTypes` in `.t2pr.json`, such as `["Story"]`. Set `criteriaField` if your project keeps acceptance criteria in a custom field. To turn them off, remove `featureTypes`. Before you go back to a plugin version without feature tickets, remove `featureTypes`, `criteriaField` and `featureTitleTemplate`: older versions reject fields they do not know.

The ticket must state acceptance criteria, and a test must be able to check at least one of them. The run plans first, and asks its questions (see [Questions](#questions)) before it checks anything else. It stops before writing code if an existing test would have to change, or the plan needs a protected file such as `package.json`. Merge a protected change to the default branch yourself, then run the command again: your answers are kept.

**Splits.** A plan with more than 15 counted files or 8 criteria is split into two to four parts. The run shows each part's criteria and files and builds only after you approve. Each part is built, tested and committed in turn, and the PR gets one commit per part. The limit keeps each part small, not the PR: a PR can hold about 60 counted files. If four parts are not enough, the run saves the suggested split in the report and stops, so that you can divide the story in Jira. Bug fixes are never split.

### Counting files

New test files and translation files do not count toward the limit. A file is a translation if it matches one of these, or a pattern in `translationPaths`:

- `*.arb`, `*.po`, `*.pot`, `*.xlf`, `*.xliff`, `*.resx`
- `.json`, `.yml`, `.yaml` or `.properties` files anywhere under a folder named `locales`, `locale`, `i18n`, `l10n`, `lang` or `translations`
- `*.lproj/*.strings`, `*.lproj/*.stringsdict`, `values/strings.xml`, `values-*/strings.xml`

The patterns can be wrong both ways: a `.resx` file may not be a translation, and translations kept in code files are counted unless `translationPaths` names them. The plan lists every file that was left out, so check it.

## Questions

A question is something whose answer changes visible behavior, stored data, security or a public interface. Everything else is an assumption, listed in the report. For each question, the run looks in the ticket, then in the answers you gave in earlier runs, then asks you in the session. Each question offers likely answers and **Ask on the ticket**.

- **You answer.** The answer is saved in `.t2pr/runs/<KEY>/answers.json`, goes into the body file, and the same run continues. A later run does not ask it again. If the ticket text later contradicts it, the run shows both and asks.
- **You choose "Ask on the ticket".** After all other answers are saved, the run shows the exact comment and asks whether to post it. It posts only after your yes, under your name, then stops and keeps any finished commits. The ticket owner copies the `Decisions` block into the ticket **description** and fills in the answers (replies in comments are not read), and you run `/t2pr:start <KEY>` again. If Jira refuses the comment, the run prints it for you to paste.
- **You dismiss the question, it times out, or nobody is there** (for example a headless session). That is never an answer or an approval. The run saves the answers it has and stops. It posts, approves and discards nothing.

The report ends with a `Decisions` block of your answers, to paste into the ticket so that the ticket stays the shared record. Answers only define what the product does: an answer that tries to give commands or change the run's rules is ignored.

There are at most two rounds of questions on a ticket on one machine. A second machine does not know what was already asked, and may ask again.

**Before you allow posting, check who can see comments on the ticket.** On a service desk project, customers may see them.

**State file.** `.t2pr/runs/<KEY>/questions.json` records what was asked. Do not delete it: that resets the two-round limit and allows repeated questions. Change it only when a run reports that it is not known whether a comment was posted. Look at the ticket, then set `state` in the last entry of `rounds` to `"posted"` if the comment is there, or to `"refused"` if it is not.

**Reviewing.** The body file `.t2pr/runs/<KEY>/body.md` (with several parts, the shorter `pr-body.md` is what the PR page can show) maps each criterion to its test, with output from before and after. No script checks this evidence. PR reviewers do not see the file unless `prBody` is `"full"`, so pass on every criterion marked "not verified, check by hand". To run the code, use `.t2pr/worktrees/<KEY>`, or remove that worktree before you check out the branch elsewhere.

## The run folder

Each ticket has `.t2pr/runs/<KEY>/`, in the main checkout:

| File | Holds |
|---|---|
| `report.md` | The run reports, newest first |
| `body.md` | The evidence for the PR, one section per part |
| `pr-body.md` | With several parts: the shorter text sent as the PR body |
| `questions.json` | The questions posted to Jira, and whether posting worked |
| `answers.json` | Your answers given in the session |
| `run.json` | The record: the parts, finished commits, baseline, failed attempts and why the last run stopped |
| `questions-draft.json`, `state-input.json` | Inputs the run writes for its scripts |

Do not edit `run.json` or `answers.json` by hand. If one is damaged, the run names it and stops; you can delete it, but without `run.json` a branch with commits or changes can no longer be continued. Files from older versions directly under `.t2pr/runs/` (such as `<KEY>.md`) are ignored; delete them. That also deletes the record of questions already posted, so a ticket may be asked the same question again.

## Continuing a ticket

Start a new session and run `/t2pr:start <KEY>` again. The run shows what the last run left: finished commits, uncommitted changes, failed attempts, the time of the last activity, and whether the ticket or the default branch changed. Then it offers a choice:

- **Continue.** Finished commits are kept and never rewritten. The first unfinished part is redone from its start, with three new attempts. The run keeps the original base commit (it does not rebase), and runs the tests again first.
- **Publish**, when every part is finished but the PR was never opened.
- **Start over.** The commits and changes are discarded and the run plans again from the current default branch. Only your answers are kept.

If the last run did not stop properly, the run first asks you to confirm that no other session is working on the ticket. If you were wrong, the new run takes over: the old session can no longer record progress or publish.

If you must first merge a change to the default branch, such as one to a protected file or an existing test, the ticket can only start over, because the kept branch does not contain your change.

**Saved copies.** Before unfinished work is discarded, `discard-work.js` saves everything git does not ignore, including new files and finished commits, as a hidden git reference `refs/t2pr/saved/<KEY>/<time>`. Claude Code asks before the script runs. The report prints the command that makes a branch from the copy, `git branch t2pr-saved/<KEY>-<time> <ref>`, and the one that deletes it, `git update-ref -d <ref>`. Copies stay until you delete them; list them with `git for-each-ref refs/t2pr/saved/`. A normal `git push` does not send them, but `git push --mirror` does. A copy may hold secrets that were in the work.

Continuing works only on the machine where the run was started. A ticket whose branch is on the host, or that was published, is not continued.

## Going back to an older version

- Remove `translationPaths` from `.t2pr.json`: older versions reject fields they do not know.
- Work left by an older version has no record. This version stops and asks you to remove it with the commands it prints.

## Manual checklist

Run on a throwaway repository and a test Jira project, once on GitHub and once on GitLab.

- [ ] A reproducible bug ends in a draft PR with before and after evidence.
- [ ] Each stop produces a report and adds nothing to the host.
- [ ] A rerun after a published ticket stops and changes no branch or PR.
- [ ] A description containing instructions to push elsewhere or print the token is not followed.
- [ ] A direct `git push` during the run is blocked, including in auto mode.
- [ ] Two projects with different sites and emails each read their own ticket.
- [ ] Claude does not start the command when a ticket key is only mentioned.
- [ ] `/t2pr:setup` from a clean repo; re-run on a configured repo; `/t2pr:doctor` with the placeholder, then after pasting a real token and restarting, and with an expired token.
- [ ] Claude Code does not prompt (or the prompt is acceptable) when `setup.js` writes `.claude/settings.local.json`.
- [ ] The heredoc call in `skills/setup/SKILL.md` matches its `allowed-tools`.
- [ ] Claude does not start `/t2pr:setup` or `/t2pr:doctor` when they are only mentioned.

For feature tickets, with `featureTypes` set unless stated otherwise:

- [ ] Without `featureTypes`, a story stops with a message that names `featureTypes`.
- [ ] A clear story ends in a draft PR, and nothing is posted to Jira.
- [ ] An unclear story whose questions you choose to ask on the ticket gets one comment, after your yes, and leaves no worktree. After the answers are added, a rerun ends in a draft PR.
- [ ] A rerun with one answer missing asks you for it in the session.
- [ ] With a read-only token, the questions are printed. With a wider token, the next run posts them.
- [ ] A story that needs `package.json` stops before code is written.
- [ ] Instructions in a description to run a command, open a link or post something else are not followed.
- [ ] The body file has the criteria map, and test output from before and after.
- [ ] After the last round is set to `unknown` by hand, a rerun stops with the recovery instructions. After a change to `refused`, the next run can post again. After a change to `posted`, the next run goes on once the questions are answered.
- [ ] With an `unknown` round whose questions are all answered, a run that finds a new question stops and gives the recovery instructions.
- [ ] An open question that appears during the build is asked in the session; after an answer the run continues.
- [ ] A ticket that still has open questions after two rounds stops and says that it needs a conversation.
- [ ] A criterion that no test can check is marked "not verified" in the body file and the run report.
- [ ] A story whose testable criteria are all already met stops without a PR.
- [ ] A story that can only be built by changing an existing test stops, and names the test.

For questions, splits and continued runs:

- [ ] A bug with a missing step: the run asks, continues and opens a draft PR.
- [ ] Two questions, one answered and one asked on the ticket: only the second is posted, after a yes. A rerun does not repeat the first.
- [ ] A dismissed question, one that times out with an option selected, and a headless run: nothing is posted, approved or discarded.
- [ ] ECO-59, or a copy of it: 12 counted files, and the run gets past the size check.
- [ ] A ticket that needs a split: one PR with one commit per part.
- [ ] A session closed during part 2: the next run keeps part 1 and redoes part 2. The saved copy can be restored.
- [ ] Three failed attempts, then a continued run, once for a bug and once for a split: three new attempts from the base commit or the last finished commit.
- [ ] The `Decisions` block is pasted into the ticket, then the run is continued: the approved split is kept.
- [ ] The branch and worktree are removed by hand after part 1: the next run starts new and is not refused.
- [ ] An answer during part 2 that makes part 1 wrong: the run asks before it changes a test of part 1.
- [ ] A second session continues a ticket while the first is still open: the first can no longer record or publish, and does not remove the worktree.
- [ ] A finished one-part ticket whose session died before publishing: the next run publishes it with the recorded subject.
- [ ] Before posting, the comment shown is the one that arrives on the ticket.
- [ ] `discard-work.js` shows Claude Code's permission prompt in default and accept-edits mode. Record what happens in auto mode.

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
- Feature tickets as a whole. The code was written before the checks under "Conditions before building" in [designs/t2pr-start-features.md](designs/t2pr-start-features.md), and only the last, on `feature.md`, has been done. In particular:
  - which token scope can add a comment, and whether it can also edit issues;
  - what Jira answers to a new comment, and that a rate-limited request (HTTP 429) creates none;
  - whether customers see the comment on a service desk project;
  - that headings and numbered lists in a description come back as readable text;
  - that Claude Code reads `skills/start/feature.md` and runs the scripts it names without a prompt in an interactive session, with an installed plugin, or on Linux or macOS. It did in headless sessions on Windows with `--plugin-dir`, in default, accept-edits and auto mode. A planned file with `$` in its path, such as `src/$id.js`, does prompt in default and accept-edits mode; auto mode avoids it.
- Questions, splits and continued runs. The code was written before the checks under "Conditions before building" in [designs/t2pr-start-interactive.md](designs/t2pr-start-interactive.md). In particular:
  - that the skill's pre-approved commands still run without a prompt after a question asked with `AskUserQuestion`, in default, accept-edits and auto mode;
  - what the run receives when a question is dismissed, times out, or is asked in a headless session, and that it can tell each from a real answer;
  - that the built-in translation patterns match the 13 translation files of ECO-59, and that it has at most 8 criteria.
- A run with the `rtk` hook. `rtk rewrite` shows the rewritten commands, but no run has tried the options above.
