# t2pr Plugin

A software engineering plugin primarily designed for [Cowork](https://claude.com/product/cowork), Anthropic's agentic desktop application — though it also works in Claude Code. Helps with standups, code review, debugging, architecture decisions, system design, testing strategy, tech debt, deploy checklists, incident response, and technical documentation. Works with any engineering team — standalone with your input, supercharged when you connect your source control, project tracker, and monitoring tools.

## Installation

```bash
claude --plugin-dir /path/to/t2pr
```

## Skills

Claude uses these automatically when relevant. You can also invoke any of them with a slash command:

| Skill | Command | Description |
|---|---|---|
| `architecture` | `/t2pr:architecture` | Create or evaluate an architecture decision record (ADR) with trade-off analysis |
| `code-review` | `/t2pr:code-review` | Review code changes for security, performance, correctness, and maintainability |
| `debug` | `/t2pr:debug` | Structured debugging session — reproduce, isolate, diagnose, and fix |
| `deploy-checklist` | `/t2pr:deploy-checklist` | Pre-deployment checklist — tests, approvals, migrations, feature flags, rollback triggers |
| `documentation` | `/t2pr:documentation` | Write and maintain technical documentation — READMEs, API docs, runbooks, onboarding guides |
| `incident-response` | `/t2pr:incident-response` | Triage an incident, post status updates, and write a blameless postmortem |
| `standup` | `/t2pr:standup` | Generate a standup update from your recent activity |
| `system-design` | `/t2pr:system-design` | Design systems and services — requirements, API design, data modeling, scaling |
| `tech-debt` | `/t2pr:tech-debt` | Identify, categorize, and prioritize technical debt, with a phased remediation plan |
| `testing-strategy` | `/t2pr:testing-strategy` | Design test strategies and test plans — what to test, test types, coverage targets |

## Example Workflows

### Morning Standup

```
/t2pr:standup
```

If your tools are connected, I'll pull your recent commits, PR activity, and ticket updates. Otherwise, tell me what you worked on and I'll format it.

### Code Review

```
/t2pr:code-review https://github.com/org/repo/pull/123
```

Share a PR link, paste a diff, or point to files. Get a structured review covering security, performance, correctness, and maintainability.

### Debugging an Issue

```
/t2pr:debug Users are getting 500 errors on the checkout page
```

Walk through a structured debugging process: reproduce, isolate, diagnose, fix.

### Architecture Decision

```
/t2pr:architecture Should we use a message queue or direct API calls between services?
```

Get a structured ADR with options analysis, trade-offs, and consequences.

### Incident Response

```
/t2pr:incident-response new The payments service is returning 503s
/t2pr:incident-response update Mitigation deployed, monitoring error rates
/t2pr:incident-response postmortem
```

Triage severity, draft communications, track the timeline, and generate a postmortem once resolved.

### Pre-Deploy Check

```
/t2pr:deploy-checklist auth-service v2.3.0
```

Get a deployment checklist customized to your service and what's changing.

## Standalone + Supercharged

Every skill works without any integrations. Some can do more with connected tools:

| What You Can Do | Standalone | Supercharged With |
|-----------------|------------|-------------------|
| Standup updates | Describe your work | Source control, Project tracker, Chat, CI/CD |
| Code review | Paste diff or code | Source control, Project tracker, Knowledge base |
| Debug sessions | Describe the problem | Monitoring, Source control, Project tracker |
| Architecture decisions | Describe the system | Knowledge base, Project tracker |
| Incident response | Describe the incident | Monitoring, Incident management, Chat |
| Deploy checklists | Describe the deploy | Source control, CI/CD, Monitoring |

## MCP Integrations

> If you see unfamiliar placeholders or need to check which tools are connected, see [CONNECTORS.md](CONNECTORS.md).

Connect your tools for a richer experience:

| Category | Examples | What It Enables |
|---|---|---|
| **Source control** | GitHub, GitLab | PR diffs, commit history, branch status |
| **Project tracker** | Linear, Jira, Asana | Ticket status, sprint data, assignments |
| **Monitoring** | Datadog, New Relic | Logs, metrics, alerts, dashboards |
| **Incident management** | PagerDuty, Opsgenie | On-call schedules, incident tracking, paging |
| **Chat** | Slack, Teams | Team discussions, standup channels |
| **Knowledge base** | Notion, Confluence | ADRs, runbooks, onboarding docs |
| **CI/CD** | GitHub Actions, CircleCI, Jenkins | Build, test, and pipeline status (no server preconfigured) |

See [CONNECTORS.md](CONNECTORS.md) for the full list of supported integrations.
