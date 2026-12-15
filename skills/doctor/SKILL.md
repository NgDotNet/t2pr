---
name: doctor
description: "Read-only check that /t2pr:start is ready to run: files, ignore rules, token, git and Jira. Only the user can start it."
disable-model-invocation: true
allowed-tools:
  - Bash(node --version)
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/doctor.js")
---

# /t2pr:doctor

This command is read-only: it changes nothing, and it does not run the project's setup or test commands.

1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/doctor.js"`. If the user asked to skip network checks, the command may also end with `--no-network`.
2. Show the output as printed. For each `fail` or `warn` line, repeat its `fix:` line.
3. Do not read `.claude/settings.local.json` and do not print the Jira token. Do not edit any file; if something must change, tell the user to run `/t2pr:setup` or edit the file by hand.
4. If the settings file differs from this session, say that the `env` block is read only when Claude Code starts, so the user must restart it.
