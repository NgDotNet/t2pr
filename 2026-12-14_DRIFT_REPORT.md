## EGM.md

*   **[Medium] Unexplained deviation**: The contract presents slash commands as the way skills run. It leaves out that Claude also uses them automatically when relevant.
    *   Design: EGM.md:9, "skills are invoked as `/t2pr:<skill>`".
    *   Code: README.md:13, "Claude uses these automatically when relevant"; skills/incident-response/SKILL.md:3 lists trigger phrases such as "production is down".
    *   Priority: A reader could assume that skills with external writes run only when someone types the command.
    *   Proposed action: Design correction
*   **[Medium] Unexplained deviation**: The contract lists external writes but not the external data that skills read.
    *   Design: EGM.md:43-54, "Global Side Effects" has a writes column only.
    *   Code: skills/standup/SKILL.md:60-69 (commits, tickets, chat discussions); skills/debug/SKILL.md:80-85 (logs, metrics, commits); skills/code-review/SKILL.md:104-105 (PR diff, CI status); skills/deploy-checklist/SKILL.md:63-71 (release diff, build status, baselines); skills/incident-response/SKILL.md:143-144 (alerts, metrics); skills/architecture/SKILL.md:74-75 (design docs).
    *   Priority: A reader deciding what access to grant would not learn that chat and monitoring data are read.
    *   Proposed action: Design correction
*   **[Low] Unexplained deviation**: The contract says skills name tools by category and not by product, but two skills name products.
    *   Design: EGM.md:14, "Skills name tools by `~~category`, not by product".
    *   Code: skills/incident-response/SKILL.md:147, "PagerDuty/Opsgenie"; skills/standup/SKILL.md:75, "Slack".
    *   Priority: The statement is too absolute, but both categories still use a `~~` placeholder for their connector sections.
    *   Proposed action: Design correction
*   **[Low] Unexplained deviation**: The Datadog server uses an endpoint path marked `unstable`, which the contract does not mention.
    *   Design: EGM.md:10, lists `datadog` with the other servers.
    *   Code: .mcp.json:37, `/api/unstable/mcp-server/mcp`.
    *   Priority: The endpoint path suggests it may change, which matters only to whoever maintains the connector.
    *   Proposed action: Design correction
*   **[Low] Unexplained deviation**: `deploy-checklist` says it will remember the deploy process. The contract does not mention this, and no file in the plugin provides storage for it.
    *   Design: EGM.md:27 and EGM.md:51, which describe the skill without it.
    *   Code: skills/deploy-checklist/SKILL.md:77; a listing of the plugin files shows only Markdown and JSON, with no storage mechanism among them.
    *   Priority: A user might rely on the process being kept between sessions.
    *   Proposed action: Code change
*   **[Low] Unexplained deviation**: The contract omits two `incident-response` rules: response times per severity and the required contents of a status update.
    *   Design: EGM.md:29 and EGM.md:39-40.
    *   Code: skills/incident-response/SKILL.md:60-65 and :69.
    *   Priority: The skill file linked from the contract states both.
    *   Proposed action: Design correction
