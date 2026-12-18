---
name: setup
description: "Writes the local files /t2pr:start needs (.t2pr.json, .gitignore entries, .claude/settings.local.json) after a short interview. Only the user can start it."
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.js" *)
  - Bash(node --version)
  - Bash(git rev-parse *)
  - Bash(git remote get-url *)
  - Bash(git config user.email)
  - Bash(git symbolic-ref --short refs/remotes/origin/HEAD)
---

# /t2pr:setup

Set up `/t2pr:start` in this project. A script, `setup.js`, validates and writes every file. You only ask the questions and pass the answers on.

## Rules

- Say first: **Never paste your Jira token into this chat.** It is added by hand later, in a file. A token pasted here stays in the transcript and must be revoked.
- Do not ask for or accept a token. If the user pastes one, do not repeat it; tell them to revoke it at https://id.atlassian.com/manage-profile/security/api-tokens.
- Do not read, write or edit `.claude/settings.local.json` or `.t2pr.json`. Use only the script's output.
- Ask one question at a time. Give a one-line definition when a term first appears (worktree: a separate checkout where the fix is made; protected paths: files a run may not change; guard: a hook that blocks pushes during a run; draft PR/MR: a pull or merge request marked not ready).

## Steps

1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.js" --inspect`. If it exits non-zero, show its message and stop. Its stdout is JSON.
2. If `existing.config.state` is not `absent`, ask one question: "Already configured. Replace it?" List `unknownFields` (a replace discards them). If no, stop and point to `/t2pr:doctor`. If yes, continue with `replaceExisting: true`. If `tracked` is not empty, show the `git rm --cached` command for the user to run and stop.
3. Show `gitRemote`, `gitHost`, `defaultBranch` and `emailSuggestion` and ask the user to confirm them. Ask for `gitHost` (`github` or `gitlab`) or `defaultBranch` when they are null. The Atlassian account email is often different from the git email: ask which to use.
4. Ask for the Jira site (`name.atlassian.net`), the project key, the test command, and optionally a setup command (prepares a fresh worktree, such as `npm ci`).
5. Ask whether `/t2pr:start` should also build feature tickets, not only fix bugs. The default is no.
   - If `keptOptionalFields` has `featureTypes`, features are already on: ask whether to keep, change or turn off that setting. To keep it, leave `featureTypes` and `criteriaField` out of the answers. To turn it off, pass `"featureTypes":[]`.
   - If yes, ask which Jira issue types are features, with the exact names Jira shows, such as `Story`. Then ask whether acceptance criteria (the checks a feature must pass) are in a custom field; if so, ask for its id, such as `customfield_10042`. If they are in the description, leave `criteriaField` out, or pass `""` to remove one already set.
   - If no, leave both out.
6. Ask whether to add Claude Code allow rules for the setup and test commands, showing each exact command string. Never offer one for `git push`; the script refuses commands it should not pre-approve.
7. Run the script with the answers as one JSON object on stdin, with this heredoc form:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.js" <<'JSON'
   {"jiraSite":"...","projectKey":"...","gitRemote":"...","gitHost":"...","defaultBranch":"...","testCommand":"...","setupCommand":"...","featureTypes":["Story"],"criteriaField":"customfield_10042","email":"...","replaceExisting":false,"allowSetupCommand":true,"allowTestCommand":true}
   JSON
   ```

   Leave out `featureTypes` and `criteriaField` as step 5 says. Add `confirmEmailChange: true` only if the user confirms replacing a different email already in the settings file.
8. Show the script's output, including its four numbered next steps, in order. If it refused, show every message and let the user fix the answers.
9. Remind the user: setup does not check that Jira works; `/t2pr:doctor` does, after the restart.
