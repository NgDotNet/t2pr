# t2pr Blueprint

## System Overview
`t2pr` (version 0.1.0) is a plugin of engineering workflow skills [`.claude-plugin/plugin.json:name`, `version`, `description`]. It is made of instructions in Markdown and configuration in JSON, with no program code. Each skill is a `skills/<name>/SKILL.md` file. `.mcp.json` configures the external tool servers. The human-written introduction and examples are in [README.md](./README.md).

## Local Interface & Invariants

### Interface
- Plugin identity: `t2pr`; skills are invoked as `/t2pr:<skill>` [`.claude-plugin/plugin.json:name`, `README.md:Skills`].
- External tool servers, all of type `http`: `slack`, `linear`, `asana`, `atlassian`, `notion`, `github`, `pagerduty`, `datadog` [`.mcp.json:mcpServers`].
- Tool placeholders: `~~chat`, `~~source control`, `~~project tracker`, `~~knowledge base`, `~~monitoring`, `~~incident management`, `~~CI/CD` [`CONNECTORS.md:Connectors for this plugin`].

### Invariants
- Skills name tools by `~~category`, not by product. Any server in the category works [`CONNECTORS.md:How tool references work`].
- No server is preconfigured for `~~CI/CD` [`CONNECTORS.md:Connectors for this plugin`].

### Side Effects
- The `slack` server uses OAuth with a fixed client ID and callback port 3118 [`.mcp.json:mcpServers.slack.oauth`].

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
| `system-design` | [SKILL.md](./skills/system-design/SKILL.md) | No `argument-hint` | Requirements, high-level design, deep dive, scale, trade-offs |
| `tech-debt` | [SKILL.md](./skills/tech-debt/SKILL.md) | No `argument-hint` | Categorizes and ranks technical debt |
| `testing-strategy` | [SKILL.md](./skills/testing-strategy/SKILL.md) | No `argument-hint` | Produces test plans and identifies coverage gaps |

Inputs come from the `argument-hint` field in each skill's front matter.

## Global Invariants
- `code-review` asks what to review when no file or URL is given [`skills/code-review/SKILL.md:Usage`].
- `incident-response` asks for the incident phase when no mode is given [`skills/incident-response/SKILL.md:Modes`].
- Postmortems are blameless, and status updates contain no speculation [`skills/incident-response/SKILL.md:Tips`].
- `tech-debt` ranks items by `(Impact + Risk) x (6 - Effort)`, each scored 1 to 5 [`skills/tech-debt/SKILL.md:Prioritization Framework`].

## Global Side Effects
These actions apply only when the matching tool is connected. The cited sections do not say to ask the user before writing.

| Skill | Writes to external tools | Source |
|---|---|---|
| `architecture` | Creates implementation tasks and links tickets | [`skills/architecture/SKILL.md:If Connectors Available`] |
| `code-review` | Links findings to tickets | [`skills/code-review/SKILL.md:If Connectors Available`] |
| `debug` | Creates a ticket for the fix | [`skills/debug/SKILL.md:If Connectors Available`] |
| `deploy-checklist` | Sets up a post-deploy metric watch | [`skills/deploy-checklist/SKILL.md:If Connectors Available`] |
| `incident-response` | Creates or updates incidents, pages on-call responders, posts status updates, creates a war room channel | [`skills/incident-response/SKILL.md:If Connectors Available`] |

The other skills list no external writes.

## System Verification
No test manifest or automated tests were found. To check the plugin manifest (not run while writing this file):

- Run: `claude plugin validate .claude-plugin/plugin.json`
