# t2pr Blueprint

## System Overview
`t2pr` (version 0.3.0) is a plugin of engineering workflow skills [`.claude-plugin/plugin.json:name`, `version`, `description`]. Each skill is a `skills/<name>/SKILL.md` file of instructions, and configuration is in JSON. The only program code is the Node.js scripts in `scripts/`, which `start` uses, with tests in `test/`; they use the standard library only [`docs/designs/t2pr-start.md:Shared definitions`]. `.mcp.json` configures the external tool servers. The human-written introduction and examples are in [README.md](./README.md).

## Local Interface & Invariants

### Interface
- Plugin identity: `t2pr` [`.claude-plugin/plugin.json:name`].
- Claude uses the skills other than `start` automatically when relevant, based on each skill's `description`. All can be invoked as `/t2pr:<skill>` [`README.md:Skills`, `skills/<name>/SKILL.md:description`].
- `setup` and `doctor` also run only when the user types them, and neither registers the guard hook [`skills/setup/SKILL.md`, `skills/doctor/SKILL.md`].
- `start` runs only when the user types it [`skills/start/SKILL.md:disable-model-invocation`]. It works in Claude Code 2.1.295 or later, not in Cowork, and needs per-project setup [`docs/start-setup.md`].
- External tool servers, all of type `http`: `slack`, `atlassian`, `github` [`.mcp.json:mcpServers`].
- Tool placeholders: `~~chat`, `~~source control`, `~~project tracker`, `~~knowledge base`, `~~monitoring`, `~~incident management`, `~~CI/CD` [`CONNECTORS.md:Connectors for this plugin`].

### Invariants
- Connector sections refer to tools by `~~category`, and any server in the category works [`CONNECTORS.md:How tool references work`]. Some skill text still names products: PagerDuty/Opsgenie [`skills/incident-response/SKILL.md:If Connectors Available`] and Slack [`skills/standup/SKILL.md:Tips`].
- No server is preconfigured for `~~monitoring`, `~~incident management` or `~~CI/CD` [`CONNECTORS.md:Connectors for this plugin`].
- `start` uses no connector [`CONNECTORS.md:Connectors`].
- `publish.js` is the only script that pushes. It pushes one commit per part (one to four) to a new branch in one push and opens a draft. It pushes only the commits that the ticket's record (`.t2pr/runs/<KEY>/run.json`) names, with the current run id, and refuses each commit that touches a protected file or holds the Jira token [`scripts/publish.js`, `scripts/lib/run-record.js`, `scripts/lib/config.js:PROTECTED_PATHS`].
- `jira-questions.js` is the only script that writes to Jira. It posts question comments on bug and feature tickets, only after the user approves the exact comment from `--preview`, and at most two rounds for a ticket on one machine [`scripts/jira-questions.js`, `scripts/lib/questions.js`, `skills/start/SKILL.md:Ask and post`].
- `start` asks the user its open questions in the session, and treats a dismissed or timed-out question as no answer: it then stops and posts, approves and discards nothing [`skills/start/SKILL.md:Asking the user`].
- Each ticket's saved state is in its run folder `.t2pr/runs/<KEY>/`: `run.json` and `answers.json` are written only by `run-state.js` (and `publish.js`, `discard-work.js` through `lib/run-record.js`), `questions.json` only by `jira-questions.js` [`scripts/run-state.js`, `scripts/lib/run-record.js`].
- Unfinished work is removed only by `discard-work.js`, which first saves it under `refs/t2pr/saved/<KEY>/<time>` and is not pre-approved [`scripts/discard-work.js`, `skills/start/SKILL.md:allowed-tools`].
- Feature tickets stop unless `.t2pr.json` sets `featureTypes` [`scripts/jira-fetch.js`, `scripts/lib/config.js:ticketKind`].
- `start` settings are read from the local `.t2pr.json` in the main checkout, which git ignores [`scripts/lib/config.js:loadConfig`].

### Side Effects
- The `slack` server uses OAuth with a fixed client ID and callback port 3118 [`.mcp.json:mcpServers.slack.oauth`].
- Invoking `start` registers a hook that blocks recognized direct push and merge commands and every connector (MCP) tool. The guard stays active for the rest of the session, until exit, `/clear` or `/resume` [`skills/start/SKILL.md:hooks`, `scripts/guard.js`, `docs/designs/t2pr-start.md:Risks and Limits`].
- `start` creates the local branch `t2pr/<KEY>` and writes a worktree and the run folder `.t2pr/runs/<KEY>/` under `.t2pr/` in the target repository. A continued run can save discarded work as hidden references `refs/t2pr/saved/<KEY>/<time>`, kept until the user deletes them [`skills/start/SKILL.md`, `scripts/discard-work.js`].

## Subdirectories & System Boundaries

| Skill | Contract | Input | Role |
|---|---|---|---|
| `architecture` | [SKILL.md](./skills/architecture/SKILL.md) | `<decision or system to design>` | Writes or evaluates an architecture decision record; refers to `system-design` for detailed frameworks |
| `code-review` | [SKILL.md](./skills/code-review/SKILL.md) | `<PR URL, diff, or file path>` | Reviews security, performance, correctness and maintainability; ends with a verdict |
| `debug` | [SKILL.md](./skills/debug/SKILL.md) | `<error message or problem description>` | Reproduce, isolate, diagnose, fix |
| `deploy-checklist` | [SKILL.md](./skills/deploy-checklist/SKILL.md) | `[service or release name]` | Pre-deploy, deploy, post-deploy and rollback checklist |
| `documentation` | [SKILL.md](./skills/documentation/SKILL.md) | No `argument-hint` | Guidance for READMEs, API docs, runbooks, architecture docs and onboarding guides |
| `incident-response` | [SKILL.md](./skills/incident-response/SKILL.md) | `<incident description or alert>` | Modes `new`, `update`, `postmortem`; severity SEV1 to SEV4 |
| `standup` | [SKILL.md](./skills/standup/SKILL.md) | `[yesterday \| today \| blockers]` | Formats recent activity as yesterday, today, blockers |
| `setup` | [SKILL.md](./skills/setup/SKILL.md) | none | Interviews the user, then writes `.t2pr.json`, three `.gitignore` entries and `.claude/settings.local.json` through `scripts/setup.js` |
| `doctor` | [SKILL.md](./skills/doctor/SKILL.md) | none | Read-only report on whether `start` is ready, through `scripts/doctor.js` |
| `start` | [SKILL.md](./skills/start/SKILL.md) | `<JIRA-KEY>` | Reproduces and fixes a Jira bug or, where enabled, plans and builds a feature ticket in up to four approved parts ([feature.md](./skills/start/feature.md)), asks the user its open questions, then opens a draft PR. A rerun continues a stopped ticket |
| `system-design` | [SKILL.md](./skills/system-design/SKILL.md) | No `argument-hint` | Requirements, high-level design, deep dive, scale, trade-offs |
| `tech-debt` | [SKILL.md](./skills/tech-debt/SKILL.md) | No `argument-hint` | Categorizes and ranks technical debt |
| `testing-strategy` | [SKILL.md](./skills/testing-strategy/SKILL.md) | No `argument-hint` | Produces test plans and identifies coverage gaps |

Inputs come from the `argument-hint` field in each skill's front matter.

## Global Invariants
- `code-review` asks what to review when no file or URL is given [`skills/code-review/SKILL.md:Usage`].
- `incident-response` asks for the incident phase when no mode is given [`skills/incident-response/SKILL.md:Modes`].
- Postmortems are blameless, and status updates contain no speculation [`skills/incident-response/SKILL.md:Tips`].
- Incident response times by severity: SEV1 immediate and all-hands, SEV2 within 15 minutes, SEV3 within 1 hour, SEV4 next business day [`skills/incident-response/SKILL.md:Severity Classification`].
- Status updates state what is happening, who is affected, what is being done and when the next update is [`skills/incident-response/SKILL.md:Communication Guidance`].
- `tech-debt` ranks items by `(Impact + Risk) x (6 - Effort)`, each scored 1 to 5 [`skills/tech-debt/SKILL.md:Prioritization Framework`].

## Global Side Effects
Except for `start`, these actions apply only when the matching tool is connected; `start` uses no connector and acts through its scripts, `git` and `gh`. The cited sections do not say to ask the user before reading or writing. `start` asks before it posts to Jira, approves a split, continues, starts over or discards work.

| Skill | Reads from external tools | Writes to external tools | Source |
|---|---|---|---|
| `architecture` | Prior ADRs, design docs, technical context | Creates implementation tasks and links tickets | [`skills/architecture/SKILL.md:If Connectors Available`] |
| `code-review` | PR diff, CI status, test results, ticket requirements, coding standards | Links findings to tickets | [`skills/code-review/SKILL.md:If Connectors Available`] |
| `debug` | Logs, error rates, metrics, deploys, config changes, commits, PRs, bug reports | Creates a ticket for the fix | [`skills/debug/SKILL.md:If Connectors Available`] |
| `deploy-checklist` | Release diff, PR approvals, build and test status, metric baselines | Sets up a post-deploy metric watch | [`skills/deploy-checklist/SKILL.md:If Connectors Available`] |
| `incident-response` | Alert details and metrics | Creates or updates incidents, pages on-call responders, posts status updates, creates a war room channel | [`skills/incident-response/SKILL.md:If Connectors Available`] |
| `standup` | Commits, PRs, ticket changes, sprint items, chat discussions | None listed | [`skills/standup/SKILL.md:If Connectors Available`] |
| `setup` | Git remote, branch and email; the local config and settings files | Writes `.gitignore`, `.t2pr.json` and `.claude/settings.local.json` in the target repository; never writes a real token | [`skills/setup/SKILL.md`, `scripts/setup.js`] |
| `doctor` | Local files and git; two requests to Atlassian (tenant lookup, one authenticated call) and, on a GitHub project, one `gh` call | Writes nothing | [`skills/doctor/SKILL.md`, `scripts/doctor.js`] |
| `start` | One Jira Cloud ticket (no comments), the git remote and, on GitHub, existing PRs | Pushes a new branch `t2pr/<KEY>` with one commit per part and opens a draft PR or merge request; posts question comments on bug and feature tickets after the user approves them, through `jira-questions.js` | [`skills/start/SKILL.md`, `skills/start/feature.md`, `scripts/jira-fetch.js`, `scripts/jira-questions.js`, `scripts/publish.js`, `scripts/run-state.js`, `scripts/discard-work.js`] |

The other skills list no external reads or writes.

## System Verification
There is no build and no `package.json`. From the repository root:

- Tests for the scripts: `node --test` [`docs/designs/t2pr-start.md:Verification Plan`]. CI runs them on Linux and Windows for pull requests and pushes to `master` [`.github/workflows/test.yml`]
- Plugin manifest: `claude plugin validate .claude-plugin/plugin.json`

Behavior that tests cannot cover has a manual checklist [`docs/start-setup.md:Manual checklist`].
