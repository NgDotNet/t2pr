# Questions, splits and continued runs in `/t2pr:start`

*   **Author:** NgDotNet
*   **Status:** Draft
*   **Date:** 2026-12-18

--------------------------------------------------------------------------------

## Overview

`/t2pr:start <JIRA-KEY>` turns a Jira ticket into a draft pull request (PR). Today it asks the user nothing. A run that meets an open question or a large feature ends, and a later run starts again from the beginning.

This design changes that in five ways:

1.  Each ticket has its own folder for everything that its runs save.
2.  The run asks the user its questions in the session, and continues with the answers.
3.  Translation files no longer count toward the size limit.
4.  A feature that is still too large can be split into at most four parts. The user approves the split, and the run builds one commit per part, all in one PR.
5.  After a lost session or almost any stop, running the command again can continue from the saved work.

All five ship in the same release. This document states only what changes from [t2pr-start.md](t2pr-start.md) and [t2pr-start-features.md](t2pr-start-features.md). Where it disagrees with them, this document applies. "PR" also means a GitLab merge request.

### Terms

*   **Run**: one use of `/t2pr:start`, from the command to its report.
*   **Run folder**: `.t2pr/runs/<KEY>/` in the main checkout. It is new in this design.
*   **Bug and feature**: decided by the ticket's issue type, through the `bugTypes` and `featureTypes` settings.
*   **Branch and worktree**: each run works on the branch `t2pr/<KEY>`, in a separate checkout at `.t2pr/worktrees/<KEY>`.
*   **Base commit**: the commit of the default branch that the ticket's branch was created from.
*   **Ticket text**: for a feature, the description and, if the project sets `criteriaField`, that field. For a bug, the description, steps and environment.
*   **Criterion**: one acceptance criterion of a feature ticket.
*   **Split**: the division of a feature into two to four parts, which the user approves.
*   **Part**: a group of criteria, and the files they need, that is built and committed together. It is **finished** when its commit is recorded.
*   **Stub**: temporary code that lets a new test run and fail on its assertion. Real code replaces it before the commit.
*   **Attempt**: one change to non-test code, followed by the new tests and the full test command. A part is built by writing its tests, seeing them fail, then making up to three attempts.
*   **Record**: `run.json` in the run folder. It holds the parts and the progress of a ticket.
*   **Body file**: `body.md` in the run folder. It holds the evidence for the PR. The PR page shows it only if the `prBody` setting is `"full"`. The default, `"empty"`, leaves the PR body empty.
*   **Protected file**: a file that a run may not change, such as CI files, build scripts, dependency files and secrets. The full list is in [SKILL.md](../../skills/start/SKILL.md#4-fix-and-test), and a project can add to it.
*   **Round**: one comment with questions, posted to Jira. A ticket can have two.
*   **Counted file**: a file that the plan creates, changes or deletes, except new test files and translation files.
*   **Baseline**: the test run made before any code changes. It shows which tests already fail.
*   **Rerun a ticket**: start a new session and run `/t2pr:start <KEY>` again. This is not Claude Code's own `/resume` command. Leaving a conversation removes the hook `guard.js`, which blocks direct pushes, and `/resume` does not bring it back.
*   **Continue**: in a rerun, keep the finished commits, the split, the baseline and the base commit, and redo the first unfinished part.
*   **Start over**: in a rerun, discard the commits, the changes and the record, and keep only the saved answers. The run plans again from the current default branch.

## The Problem

The run ends at every open question, even when the user is there and could answer it.

**A large feature produces nothing.** Ticket ECO-59, which adds an "Account Status" screen, stopped at planning with no code written. Its plan changed 25 files, and the limit is 15. Of the 25, 13 were translation files, which change whenever text is added and say little about the size of the work. The run suggested four parts, but it had no way to build them.

**A question costs a full round trip.** A feature run posts its questions to Jira and ends. The user has to wait for the ticket to be edited and then run the command again, even if they knew the answer. A bug run with a missing detail also ends, and posts nothing.

**An interrupted run loses its work.** If the session dies or three attempts fail, the next run refuses to start, because the branch and worktree still exist. The user must delete them, with any code they hold, and start from nothing.

### What the evidence supports

The changes in this design do not have equal support:

| Change | Evidence |
|---|---|
| Run folder | No recorded problem. The other changes need a place for their saved state |
| Translation files are not counted | ECO-59. Its count drops from 25 to 12 if the patterns match its 13 translation files, which is [still to be checked](#conditions-before-building) |
| In-session questions | No recorded run. The need follows from the current rules |
| Splits and continued runs | No recorded ticket. ECO-59 does not need a split on file count. They are included because the author expects some single stories to hold a big feature |

Splits and continued runs also carry the most risk. They change the only script that pushes, and they relax the rule that keeps two sessions off one ticket.

ECO-59 could still stop for another reason. Its number of criteria is not known, and more than 8 also makes a plan too large.

## Goals

### Run folder

*   **One folder per ticket.** The report, body file, questions, answers, approved split and progress of a ticket are all in its run folder.

### Questions

*   **The run asks, then continues.** Bug and feature runs ask the user in the session and go on in the same run. Questions are asked after planning and before any code is written. One that appears during the build is asked then, not guessed.
*   **An answered question is not asked again.** Answers are saved in the run folder, and a later run reads them. If the ticket text contradicts a saved answer, the run shows both and asks.
*   **Jira is for what the user cannot answer.** The run posts only the questions that are still open, in one comment, and stops. It keeps any finished commits. This applies to bugs too. If the Jira token cannot add comments, the run prints the text for the user to paste.
*   **The run asks before it posts.** It shows the exact comment and waits for a yes. A dismissed prompt, or a run with nobody to answer, posts nothing.
*   **Answers are shared.** They go into the body file, and the report prints a block to paste into the ticket. The PR shows them only if `prBody` is `"full"`.

### Size and splits

*   **Translation files do not count** toward the limit of 15 files. The report shows how many were left out.
*   **A large feature can be built.** If the plan is still too large, the run proposes a split and builds it only after the user approves.
*   **Every part has a limit.** A part is planned with at most 15 counted files and 8 criteria, and a ticket has at most 4 parts. The limit applies to the plan. If a built part turns out larger, the report gives the real number. The limit now keeps each build step small. It no longer means that the PR is small enough to review easily. A PR can therefore hold about 60 counted files, plus translation files and new test files. If four parts are not enough, the run saves the suggested split and stops before writing code, so that the story can be divided in Jira.
*   **One commit per part, one branch and one PR per ticket.** Nothing is pushed until every part is finished.
*   **Every pushed commit is checked.** Each commit passes the checks for protected files and the Jira token that a single commit passes today. A protected file or the Jira token that is added in one part and removed in a later one is still caught. No check looks for other secrets.
*   **Each part is tested.** Each part needs a test that failed before its code was written, unless the approved split gave a reason for having none. The run stops after three failed attempts at a part. If the user continues, the part gets three more.

### Continued runs

*   **A rerun can use saved work after any stop during the build**, such as a lost session, three failed attempts or a question posted to Jira. This applies to bugs and unsplit features too. If the stopped run left a branch or worktree, the user chooses to continue or start over after seeing what exists. If it left only saved answers, the new run uses them without asking.
*   **Finished commits are kept and never rewritten.** If a late answer makes a finished part wrong, the run says so before it continues, and corrects it in the part that is being built.
*   **One exception:** if the user must first merge a change to the default branch, such as one to a protected file or to an existing test, the ticket can only start over. Finished parts are then lost, although a copy is saved.
*   **The run asks before it discards work**, and saves a copy first.

### How success is measured

*   **For the release:** the 13 translation files of ECO-59 are not counted, and the ticket reaches a draft PR or stops for a reason other than size. A test ticket that needs a split reaches one PR with one commit per part. A run that is interrupted between two parts continues and keeps the finished commits.
*   **In use:** the share of tickets that end in a PR, with the last stop reason of the others. The author counts them by hand from the `report.md` files on their machine. No target is set, because there is no current figure to compare with.

## Non-Goals

*   **Moving or reading the old files** directly under `.t2pr/runs/`. The author will delete them. This also deletes the list of questions already posted, so a ticket may be asked the same question again.
*   **More than one PR per ticket.**
*   **Splitting a bug fix.** Bug runs have no size limit today, and this design adds none.
*   **Rebasing a kept branch.** A continued run keeps the commit it started from.
*   **Continuing through Claude Code's `/resume`.**
*   **Continuing on another machine.** The run folder and unpushed commits exist only where the run was started.
*   **Making a large PR easy to review.** In the features design, the limit of 15 files also kept the PR small. Here it only keeps each part small. The reviewer receives all parts at once, and a project that squashes on merge loses the separate commits.
*   **Proving that a person approved.** The model records answers and approvals, so a saved file is not proof. Asking first is an instruction to the model, not a control that a script enforces.
*   **Changing the `prBody` default.** The author has a separate plan for that.

## Open Questions

*   **Do pre-approved commands still work after the run asks a question?** The skill's `allowed-tools` list lets named scripts run without a permission prompt. If that ended at the first question, every later command would ask the user. Claude Code's [documentation](https://code.claude.com/docs/en/skills#pre-approve-tools-for-a-skill) says that the approval "clears when you send a message after the turn that invokes the skill ends". A question asked with the `AskUserQuestion` tool is inside that turn, so the approval should survive. The documentation does not say whether an answer counts as a message. See [Conditions before building](#conditions-before-building).
*   **What does the run receive when the user dismisses a question, or in a headless session?** No answer was found in the documentation on 2026-12-18. The check "No answer is recognizable" below settles this.
*   **Which Jira token scope allows adding a comment?** This is still open from the features design. Until it is known, printing the text for the user to paste is the fallback. This does not block the release.

## Conditions before building

| Check | Passes when | If it fails |
|---|---|---|
| **Questions keep the approval.** In an interactive session, ask with `AskUserQuestion`, answer, then write an input file and run a plugin script that reads it. Repeat in default, accept-edits and auto mode | The script runs without a new prompt | Design the question flow again before building it |
| **No answer is recognizable.** Dismiss a question, let one time out, and ask one in a headless session | The run can tell each case from a real answer | Treat any unclear result as "no answer" and stop. If a timeout with an option selected looks the same as a real answer, remove `jira-questions.js` from `allowed-tools`, so that Claude Code asks before anything is posted. Discarding already has that prompt |
| **The bug flow works.** Complete one real bug run. This is still open from the features design | The run ends in a draft PR | Fix the bug flow first, because features share its steps |
| **The feature flow works.** Complete one real feature run without a split, with the current version | The run ends in a draft PR | Fix the feature flow first, because a split repeats it for every part |
| **ECO-59 fits.** Get its criteria and file list | At most 8 criteria, and the built-in patterns match its 13 translation files | Add the missing pattern, or use ECO-59 as the test ticket for splits |

## Critical User Journeys (CUJs)

### CUJ 1: The user answers a question

*   **Given**: a feature ticket with clear criteria, except for one open question. The user is at the keyboard.
*   **When**: the run finishes its plan and asks the question, and the user answers.
*   **Then**: the answer is saved, the plan is updated, and the same run goes on to a draft PR. Nothing is posted to Jira. The body file and the report contain the answer.

### CUJ 2: The user cannot answer one of two questions

*   **Given**: a plan with two open questions.
*   **When**: the user answers the first and chooses "Ask on the ticket" for the second.
*   **Then**: the first answer is saved. The run shows the exact comment, posts only the second question after a yes, and stops. On the next run, the first question is not asked again. The run looks for the second answer in the ticket text and, if it is missing, asks the user.

### CUJ 3: A large feature is built in parts

*   **Given**: a plan with 34 counted files and 12 criteria.
*   **When**: the run proposes three parts and the user approves them.
*   **Then**: the run builds, tests and commits each part in turn, then pushes one branch with three commits and opens one draft PR.

### CUJ 4: The session dies during part 2

*   **Given**: part 1 of 3 is committed, and part 2 has uncommitted changes.
*   **When**: the user starts a new session, runs `/t2pr:start <KEY>` again, and confirms after seeing the state.
*   **Then**: the changes of part 2 are saved as a recoverable copy and removed from the worktree. Part 1 is unchanged, part 2 is redone from its start, and the run goes on to part 3.

### CUJ 5: Nobody is there to answer

*   **Given**: a headless session, or a question that the user dismisses or lets time out.
*   **When**: the run needs an answer or an approval.
*   **Then**: the run saves the answers it already has and stops. It posts, approves and discards nothing.

### CUJ 6: A bug fix fails three times

*   **Given**: a bug run that stopped after three failed attempts. Nothing is committed.
*   **When**: the user runs the command again, reads what was tried, and chooses to continue.
*   **Then**: the old changes are saved as a copy and removed. The run keeps the base commit, the baseline and the notes on the failed attempts, and gets three new attempts.

### CUJ 7: A late answer makes a finished part wrong

*   **Given**: part 1 of 3 is committed. A question came up during part 2 and was posted to Jira.
*   **When**: the user runs the command again after the ticket was answered, and the answer contradicts part 1.
*   **Then**: the run names the tests of part 1 that must change and asks. After a yes, part 2 includes the correction. The commit of part 1 stays as it is.

## Technical Plan (Architecture)

### Flow of a run

```text
 /t2pr:start KEY
        |
 preflight.js, jira-fetch.js
        |
 run-state.js show, then ask the user if there is earlier work
        |
        +-- nothing to keep --> new worktree ---------------------------> PLAN
        +-- start over -------> discard-work.js --to base, new worktree -> PLAN
        +-- continue ---------> discard-work.js --to part, run the tests -> BUILD
        +-- all finished -----> PUBLISH
        +-- stop

 PLAN     plan -> questions -> protected files -> size -> approve split
          -> run-state.js start -> setup and baseline -> BUILD
          Each step can stop the run (see Planning order). A question that the
          user cannot answer: show comment, ask, jira-questions.js, stop.

 BUILD    for each unfinished part:
          tests fail -> build -> tests pass -> evidence -> commit
          -> run-state.js part-done

 PUBLISH  publish.js (reads run.json, checks every commit, pushes once)
          -> report
```

Before it starts over, continues or publishes earlier work, the run gets a new run id, after the user has answered every question about that work.

If the ticket text changed since the split was approved, a continued run first checks whether the unfinished parts must be planned again (see [Splits](#splits)). A run that stops before `run-state.js start` has changed no files, so it removes its worktree and branch, as every run without commits or changes does.

A bug fix and an unsplit feature are handled as a split with **one part**. All runs therefore use the same record and the same checks in `publish.js`.

### Components

| Component | Change | Role in this design |
|---|---|---|
| `scripts/run-state.js` | New | Saves answers and progress, and tells a rerun what it found |
| `scripts/discard-work.js` | New | Saves a copy of unfinished work, then removes it |
| `scripts/lib/run-record.js` | New | Reads, checks and writes the record for the scripts that use it |
| `scripts/publish.js` | Changed | Accepts several commits, and checks each one against the record |
| `scripts/check-paths.js` | Changed | Also counts files and names the translations |
| `scripts/jira-fetch.js` | Changed | Returns the ticket hash and earlier questions for bugs too |
| `scripts/jira-questions.js` | Changed | Also posts questions about bugs |
| `scripts/lib/questions.js`, `config.js`, `checks.js`, `scripts/setup.js` | Changed | Question rounds, paths and settings, the doctor's checks, and keeping the new setting |
| `skills/start/SKILL.md` | Changed | The bug steps and the rules that both types share, including reruns and questions |
| `skills/start/feature.md` | Changed | Planning, splits and the build of each part |

`guard.js`, `preflight.js` and the doctor script do not change.

### Files in the run folder

`.t2pr/runs/<KEY>/` holds these files. The table names the main writer of each.

| File | Writer | Holds |
|---|---|---|
| `report.md` | Model | The run reports, newest first. No script or later run reads state from it |
| `body.md` | Model | The evidence for the PR, with one section for each part. A part writes its section before its commit, so that a lost session does not lose it. A part that is redone replaces its section |
| `pr-body.md` | Model | Only for a ticket with several parts: the shorter text that is sent as the PR body |
| `questions-draft.json` | Model | The input for `jira-questions.js` |
| `state-input.json` | Model | The input for `run-state.js`. A file keeps ticket text out of shell commands |
| `questions.json` | `jira-questions.js` | The questions that were posted, and whether posting worked. Same format as today |
| `answers.json` | `run-state.js` | Each question that the user answered in the session, with the answer, the time and, if it was posted, its number. Answers in the ticket are not copied, so a later edit to the ticket cannot conflict with a copy |
| `run.json` | `run-state.js` | The run id, ticket hash, base commit, parts, finished commits, baseline failures, failed attempts, stop reason and last activity time |

**The PR body.** Today the body is limited to 8,000 characters. With several parts, that limit applies to each section of `body.md`, and to `pr-body.md` as a whole. `pr-body.md` leaves out the test output, but keeps everything that `feature.md` already says must be kept: every criterion, assumption and conflict, the steps for what was not verified, and the `Decisions` entries on security, permissions or stored data. It also holds the answers. If it is too long, the summary is cut first. As with `body.md`, the PR page shows it only if `prBody` is `"full"`.

The **ticket hash** is a fingerprint of the ticket text, and shows whether the text changed. The ticket text of a bug includes the steps and environment, because an answer can be added to any of them.

One shared function builds every path in this folder. Files from the old layout are ignored.

### The record: `run-state.js`

This new script writes `answers.json` and `run.json`. Two other scripts change `run.json`, through the same shared code: `publish.js` marks it as published, and `discard-work.js --to base` deletes it. The script checks its input, writes each file in one step so that a crash cannot leave half a file, and reads commit ids from git instead of accepting them from the model.

It has nine commands: `show`, `answer`, `start`, `revise`, `baseline`, `attempt`, `stop`, `continue` and `part-done`. The [implementation plan](#3-scriptsrun-statejs-create) describes each one. These rules hold for all of them:

*   A split has at most 4 parts. For features, a part is refused if its plan has more than 15 counted files or 8 criteria.
*   A finished part cannot change.
*   A part is recorded as finished only if it is exactly one commit after the last finished one and the worktree is clean.
*   A new record can be created only on a branch without commits. It replaces any older record, and clears `body.md` and `pr-body.md`.

**A damaged file.** If `run.json` or `answers.json` cannot be read, the run stops and names the file and the problem. The user can delete it. Without `run.json`, a branch with commits or changes can no longer be continued.

**Git decides what is finished.** If the commits on the branch differ from the record, the run stops and shows both. The record keeps the commit ids, so that a commit that was amended or replaced is noticed even if its subject is the same. There is one exception: a crash between a commit and `part-done` leaves one extra commit. If its subject fits the next part, or equals the title form when there is only one part, the run offers to record it.

**The run id keeps out an old session.** `start` and `continue` print a new id. Every later command that changes the record, `discard-work.js` and `publish.js` need that id, and refuse an old one with "another session took over this ticket". `show` does not print it. An old session can therefore still edit files in the worktree, but it cannot record or publish anything. A session whose id is refused or lost only reports what happened. It does not run `stop`, and it does not remove the worktree or branch, because another session may be using them. The last activity time is set by every command that changes the record. A long build changes nothing there, so the time can be old although a session is active.

**The record is not proof of approval.** The model calls `start` after the user says yes, and the script cannot check that the user did.

### Asking and posting questions

A question is something whose answer changes visible behavior, stored data, security or a public interface. For a bug, that means an answer that changes what correct behavior is, or that is needed to reproduce the bug. Everything else is an assumption, and goes in the report.

For each question, the run takes these steps in order until it has an answer:

1.  look in the ticket text
2.  look in `answers.json`
3.  ask the user, in the session
4.  offer to post the question to Jira, then stop

If the ticket text and a saved answer disagree, the run shows both and asks which applies.

**How the run asks.** It uses `AskUserQuestion`, which takes at most four questions at a time, each with two to four choices and a field for free text. Each question offers the likely answers and "Ask on the ticket".

| The user | The run |
|---|---|
| Answers | Saves the answer and continues |
| Chooses "Ask on the ticket" | Adds the question to the comment. If it is already on the ticket, stops and says so |
| Is unclear, or says "you decide" | Proposes one answer and asks for a yes |
| Dismisses the question, lets it time out, or is not there | Saves the earlier answers and stops. Posts nothing. During the build, the stop note names the open question, and the next run asks it first |

Claude Code has a setting, `askUserQuestionTimeout`, that closes an unanswered question. Its [documentation](https://code.claude.com/docs/en/tools-reference#question-auto-continue-timeout) (read on 2026-12-18) says that it submits any options already selected and tells Claude that the user may be away. The run must never treat this as an answer or an approval, even if an option was selected.

**Posting.** After all answers are saved, the run gets the exact comment from `jira-questions.js --preview`, which checks the questions and prints the comment without sending it. The run shows it and asks whether to post it. If the user says yes, the run posts with the same input file. `jira-questions.js` stays pre-approved, so this question is the only confirmation. If Jira refuses the comment, the run prints it for the user to paste. The script changes in four ways:

*   It has a preview mode.

*   It accepts bug tickets.
*   The comment says "before work on this ticket can continue", which fits both types.
*   It allows a second round if the ticket text changed, as today, or if every question in the first round has a saved answer. The limit of two rounds stays. If a third would be needed, the run posts nothing, prints the questions and says that the ticket needs a conversation.

**A question during the build** is asked in the same way. If the user cannot answer, the run posts it, keeps the finished commits and stops.

**An answer that makes a finished part wrong.** The run says so and puts the correction in the part that is being built, which is never finished when a question is open. The tests of the finished part then assert the wrong behavior, so the correction may change them, under these rules:

*   Only tests that an earlier part of this ticket added can change. Tests that existed at the base commit never change.
*   The run names each test and its new assertion, and continues only after a yes.
*   `body.md` lists the changed tests.

The correction may take the part over 15 counted files.

### Planning order

Today the size check comes before the questions, so a large ticket stops before anyone can clarify it. The new order for features is:

1.  **Stops before any question:** the ticket text states no acceptance criteria, as today. Also, whatever the answers are, no criterion can be tested or an existing test must change. An existing test is one that existed at the base commit.
2.  **Questions.** The answers update the plan, and step 1 is checked again. If more than 10 questions are left to post, the run posts nothing and stops, because the ticket needs a conversation.
3.  **Protected files.** If any part of the plan needs one, the run stops and names the change. The user makes that change separately, merges it into the default branch and runs the command again. The answers are already saved.
4.  **Size.** If the plan has more than 15 counted files or 8 criteria, the run proposes a split.
5.  **Split approval**, then setup, the baseline and the build.

Bug runs have no size check.

### Counting files

`check-paths.js` already receives every planned file. It now also returns which files are translations and how many are counted, so the model does not count them itself. The run names the new test files in a separate argument, because they do not count either.

A file is a translation if it matches a built-in pattern or one in the new `translationPaths` setting in `.t2pr.json`. The built-in patterns are:

*   **by type:** `*.arb`, `*.po`, `*.pot`, `*.xlf`, `*.xliff`, `*.resx`
*   **by folder:** files ending in `.json`, `.yml`, `.yaml` or `.properties`, anywhere under a folder named `locales`, `locale`, `i18n`, `l10n`, `lang` or `translations`
*   **by platform:** `*.lproj/*.strings`, `*.lproj/*.stringsdict`, `values/strings.xml` and `values-*/strings.xml`

Source code in an `i18n` folder is still counted. The patterns can be wrong in both directions. A `.resx` file, or a `.json` or `.yml` file in a listed folder, may not be a translation. Translations kept in code files are counted unless the setting names them. The plan lists every file that was left out, so the user can see a wrong match. A pattern made only of `*`, `**`, `.` and the separators `/` and `\` is refused. Other patterns that are too wide, such as `*.*`, are not. If a plan is too large, the message names `translationPaths`.

### Splits

The run splits by behavior, not by layer such as "data" or "screens". Each criterion belongs to exactly one part, and supporting code goes into the first part that needs it. When a part ends, none of its stubs are left, its own tests pass, and no test fails that passed in the baseline or in an earlier part. The one exception is the [correction of a finished part](#asking-and-posting-questions).

The approval shows, for each part, its name, criteria, files and number of counted files. It also shows the totals, and any part without a test that fails first, with the reason. The user can approve, ask for a different split, or stop.

If four parts are not enough, the run writes the suggested split in `report.md` and stops before any code is written.

The record holds only the names, criteria and files of the parts. The details of a part are planned when it starts, from the code as it is then. At that point the run does three things:

*   It calls `run-state.js show` and reads the ticket and `feature.md` again, because a long session can lose early details.
*   It checks the planned files of every unfinished part for protected files, so that a stop comes as early as possible.
*   It compares its plan with the approved split. Other files are allowed if the criteria stay the same, and the report lists them. If the part now needs more than 15 counted files, the run proposes a new split of the unfinished parts. If all four parts are used, it asks whether to build the part as it is or stop.

A part is not split after it is built. Before each commit, `check-paths.js` counts the files that really changed, and the report and `body.md` give the number.

If the ticket text has changed since the approval, the run compares its criteria and answers with the saved ones. If one differs, the run plans the unfinished parts again and asks again. If none differs, for example because the user pasted the `Decisions` block, it keeps the parts. In both cases it calls `revise`, which saves the new ticket hash.

### Commits and publishing

With one part, the commit subject is the PR title, as today. A later run that publishes a finished ticket uses the recorded subject as the title, unchanged. With several, each subject is the title template filled with the part's own summary, followed by `(part <n>)`, where `<n>` is the part's number. With the default template, an example is `feat: show the account status [ECO-59] (part 2)`. The PR title describes the whole feature.

`publish.js` reads `run.json` and pushes only if all of these are true:

*   The run id is the current one.
*   Every part in the record is finished.
*   The commits that the default branch on the host does not have are exactly the recorded ones, in the same order, each with one parent.
*   The first commit's parent is the recorded base commit.
*   Each commit, compared with its own parent, changes at least one file, touches no protected file and does not contain the Jira token.
*   With one part, the subject equals the PR title. With several, each subject ends with `(part <n>)`, in order.

Checking each commit matters because the Jira token or a protected file that is added in part 1 and removed in part 3 does not show in the final code, but is still in the pushed history.

A missing or damaged record blocks the push. The push itself does not change: it creates a new branch in one step, so all parts arrive or none do. After a push, the record is marked as published.

### Rerunning a ticket

After reading the ticket, every run calls `run-state.js show`, which also checks the branch on the host. On GitHub the run then looks for a PR from that branch, open or closed, as today. The first row that applies is used:

| `show` reports | Meaning | The run |
|---|---|---|
| `on-host` | The branch is on the host. A PR found by the run counts too | Stops |
| `published` | The record is marked as published, the branch is no longer on the host, and the local branch still exists | Stops, and tells the user how to remove the local copy |
| `new` | No branch and no worktree | Starts new without asking. Shows the saved answers and uses them again |
| `empty` | A branch or worktree without a record, commits or changes, left by a session that died while planning | Asks whether another session is working on the ticket, then removes it and starts new |
| `no-record` | No record, but there are commits or changes | Stops, and gives the commands that remove them. Says first that these delete unsaved work and keep no copy |
| `mismatch` | The commits differ from the record | Stops in the same way |
| `one-extra` | One commit was made but not recorded | Offers to record it, with `part-done` after `continue`, then goes on with the rows below. If the user declines, offers to start over |
| `start-over-only` | The user had to merge a change first | Asks whether it is merged, and offers only to start over, because the kept branch does not contain it |
| `all-finished` | Every part is finished | Offers to publish or start over |
| `some-finished`, `none-finished` | Parts are left to build | Offers to continue or start over |

Before offering a choice, the run shows the finished commits, the uncommitted changes, the failed attempts and the time of the last activity. It also shows whether the ticket text or the default branch changed. What else it asks depends on what the last run left:

*   **No note.** The session died, or is still active. The run asks the user to confirm that no other session is working on the ticket. The last activity time helps only if it is long ago. If the user is wrong, the new run id stops the old session from recording or publishing.
*   **A note.** The last run stopped properly and said why, for example after three failed attempts. The run shows the note and the failed attempts, and asks what has changed. The reply is saved as an answer only if it defines what the product does.
*   **An open question.** The run looks for the answer in the ticket, then asks the user. It does not continue without one.
*   **A failed publish.** If a check refused a commit, publishing again cannot help, because commits are never rewritten. The run then recommends to start over.

Only after the last of these questions does the run call `run-state.js continue`, which issues the new run id. The next step is `discard-work.js` or `publish.js`. If the user dismisses a question, nothing has changed.

A run that stops without commits or changes, for example because the setup command failed, removes its worktree and branch, as today, and deletes its record with `run-state.js clear`. The next run then starts new, with the saved answers but without the note or the approved split.

A continued run keeps the old base commit and reports how many commits the default branch has gained. It does not rebase. It runs the tests again before building, and stops if a test fails that is not in the recorded baseline. If the last run stopped before it recorded a baseline, the run first repeats the setup command, and this test run is the baseline. If the worktree is missing but the branch exists, the run first creates the worktree again with `git worktree add`, repeats the setup command, and only then discards anything. If git refuses because the old folder is still registered, or is still on disk, the run stops and prints the command that fixes it.

### Discarding unfinished work: `discard-work.js`

An unfinished part is always redone from its start. The code of a failed attempt is never built on.

This new script works only in the ticket's own worktree, and only on its own branch. A continued run skips it if there are no changes and no extra commit. It has two modes:

*   **`--to part`** returns to the last finished commit, or to the base commit if no part is finished. It keeps `run.json`.
*   **`--to base`** returns to the base commit, and deletes `run.json`, `body.md` and `pr-body.md`. The run can then remove the worktree and branch with the commands it has today.

It first saves everything that git does not ignore, including new files and finished commits, under a hidden git reference: `refs/t2pr/saved/<KEY>/<time>`. It prints the command that brings the work back and the command that deletes the copy. Copies are kept until the user deletes them. A normal `git push` does not send this reference, but `git push --mirror` does. If the copy cannot be saved, nothing is discarded. Ignored files, such as installed packages, stay in place.

The script is **not** in the skill's `allowed-tools`, so Claude Code shows its own permission prompt after the run's question. This backs up the confirmation, with limits: in auto mode a classifier may decide instead of the user, and nothing is shown if permission checks are turned off.

### Reports

*   A stopped run first says how to continue: start a new session and run `/t2pr:start <KEY>` again. The commands that remove the worktree come after that, with a warning if finished commits would be lost. `/t2pr:doctor` gets the same warning.
*   If the run has saved answers, the report ends with a `Decisions` block to paste into the ticket, in the same form as a posted comment:

    ```text
    h3. Decisions
    1. Should closed accounts appear in the list?
    Answer: No
    ```

## Alternatives Considered

Each table gives the trade-off that decided the choice.

### Scope of the release

| Alternative | For | Reason for rejection |
|---|---|---|
| Release only the file count and questions first, and add splits and continued runs later | Lower risk. Enough for ECO-59 on file count. Leaves `publish.js` unchanged | A single story can hold a big feature. Such a story could not be built until the later release |
| Splits without continued runs | Less saved state | A failure in a late part would leave the user to finish the ticket by hand |
| Start over after an interruption, and keep only the answers | Always plans from current code. Needs no progress record | Finished parts would be lost, and a run with several parts can take more than an hour |

### Questions

| Alternative | For | Reason for rejection |
|---|---|---|
| Keep asking the user nothing | No change to the rules. Works without anyone present | Every open question ends the run, even when the user knows the answer |
| Post every question to Jira first | The ticket stays the one shared record | The user waits for a ticket edit to settle something they could answer at once |
| Print questions about bugs, and never post them | Projects with only bugs never need a token that can write | The question would not reach the ticket owner without manual work. Printing stays as the fallback when Jira refuses the comment |
| Show Claude Code's permission prompt before posting | Backs up the confirmation, also in unattended runs | It adds a second confirmation each time. The remaining risk is that the model posts without asking |

### Size and splits

| Alternative | For | Reason for rejection |
|---|---|---|
| Keep counting translation files | No new setting or patterns | They change whenever text is added, so they say little about the size of the work |
| Recognize translations only through the project setting | Exact for each project, with no wrong matches | A project that has not set it gets no benefit, and ECO-59 would still stop |
| Let the model decide which files are translations | Least to build | The count can differ between runs of the same ticket, and nothing checks it |
| Suggest a split and stop | No change to the build or to publishing | The run ends with no code, as it did for ECO-59 |
| Let the user approve going over the limit, with one commit | No change to `publish.js` and no split record | The reviewer gets one large commit, and one failure affects the whole feature |
| One PR per part | The smallest reviews. Each push still has one commit | It conflicts with one PR per ticket. Later parts would also wait for earlier ones to merge, or be stacked on them |
| Build in parts, but publish one commit | `publish.js` stays as it is | The reviewer cannot read the feature part by part |
| No limit on the number of parts | Any story could be built | All parts arrive in one PR, and a very long session can lose early details |

### Saved state and publishing

| Alternative | For | Reason for rejection |
|---|---|---|
| The model writes the record with the Write tool | No new script | A wrong commit id or damaged file is noticed only when a later run reads it |
| Keep progress only in commit messages | Finished parts can never disagree with git | Git does not show the baseline failures, the failed attempts or the approved split |
| Pass the number of commits to `publish.js` as an argument | Small change. Bug runs stay as they are, and a damaged record cannot block them | The model could pass a number that matches the commits while a part is missing |
| Without a record, let `publish.js` keep today's rule of exactly one commit, and use a record only for splits | A damaged record could not block a bug fix | Bugs and unsplit features could not be continued with their baseline and failed attempts. A record that was lost would also look like a ticket that never had one |
| Let `publish.js` accept any number of commits up to four | No argument and no record | Unfinished work and accidental extra commits would be pushed as if they were complete |

### Unfinished work

| Alternative | For | Reason for rejection |
|---|---|---|
| Let the user choose between keeping the changes and redoing the part | Saves work that was nearly finished | The kept code may be half-edited, or lack the proof that its tests failed first |
| Let the user discard the changes by hand | No script can delete work | Each continued run needs a manual step, and a wrong command can delete work with no copy |
| Save the copy with `git stash` | A familiar command | It adds entries to the user's own stash list, where they can be mixed up or dropped. The hidden reference keeps them apart |
| Commit the leftovers, rename the branch to keep them, and create a new worktree | No `git reset --hard`, and perhaps no new script | The commit runs the user's own hooks, which can refuse it. The saved branches show in `git branch`, and `git push --all` sends them |
| Run the discard without a permission prompt | One confirmation instead of two | The prompt backs up the only step that removes work |

### Old files

| Alternative | For | Reason for rejection |
|---|---|---|
| Read or move the old files under `.t2pr/runs/` | Keeps the record of questions already posted | Migration code would serve only files that are about to be deleted |

## Risks and Limits

| Risk or limit | What reduces it | What remains |
|---|---|---|
| `publish.js` is the only script that pushes, and it changes | Every commit is checked on its own for protected files and the Jira token, without relying on the record. The change is reviewed separately | The checks on the number, order and base of the commits rely on a local record that the model can ask a script to write |
| An answer tries to give commands, name protected files or change the run's rules | The skill accepts answers only for what the product does | This is an instruction to the model |
| Two sessions work on one ticket | The run asks first. An old session loses its run id, and then removes nothing | It can still edit files in the worktree |
| The model posts or approves without asking | The skill tells it to ask. The exact comment is shown first | Nothing enforces this (see [Non-Goals](#non-goals)) |
| A timed-out question is taken for an answer | The skill forbids it. Checked before building | Depends on what Claude Code reports |
| A secret other than the Jira token is committed | Files that usually hold secrets are protected | It is pushed, and stays in the history even if a later part removes it |
| A saved copy of discarded work holds secrets | It stays on the user's machine, and the delete command is printed | It is kept until the user deletes it |
| A long session loses early details | Each part starts by reading the record, the ticket and the rules again. At most four parts | The model may still forget a rule in the middle of a part |
| A part grows beyond the approved split | The plan is checked again when the part starts | The built part is counted and reported, not limited |
| Files are wrongly treated as translations | The plan lists them | The user must notice |
| The kept base commit is old | The run reports how many commits the default branch has gained | The PR can have merge conflicts |
| An unreliable test fails when a run is continued | None | The run stops until the test passes |
| Each part runs the full tests at least twice, and each run can take up to 10 minutes, Claude Code's default limit for one command | None. A setting for a command that runs only some tests could help later | A ticket with four parts can take more than an hour |
| Cost is not limited | Four parts, and three attempts each | Not estimated, because no split has been run |

## Non-Functional Requirements

### Release and rollback

*   After this release, work left by an older version has no record, so the run stops and asks the user to remove it, as today.
*   An older version rejects `translationPaths` as an unknown setting. Remove it before going back.

## Detailed Implementation Plan

All scripts use only the Node.js standard library and keep the existing shape: `run(argv, deps)` returns an exit code, and settings, git and output come through `deps`. Paths below are relative to the repository root. `KEY` is the issue key in upper case, `ROOT` is the main checkout, and `WT` is the ticket's worktree, `ROOT/.t2pr/worktrees/KEY`.

### Shared formats

**`run.json`**

```text
{
  version: 1,
  key, kind: "bug" | "feature",
  runId,                             random, replaced by start and continue
  ticketHash, base,                  base is a commit id
  lastActivity,                      ISO 8601 time
  stopNote: null | text,             why the run stopped, shown by the next run
  startOverOnly: true | false,       true when the user must merge a change first
  baseline: null | [test name],      null until the baseline has run
  published: true | false,
  parts: [{
    name, criteria: [text], files: [path], newTestFiles: [path],
    noFailingTestReason: null | text,
    commit: null | id, subject: null | text,
    attempts: [{ time, summary, active }]    active: false after "continue"
  }]
}
```

A `stopNote` of `null` on an unfinished record means that the session ended without stopping properly, or is still active. `startOverOnly` is set when the build needs a change that the user must first merge into the default branch, such as one to a protected file or to an existing test. Nothing clears it except a new record.

When the model sends parts to `start` or `revise`, each one is `{ name, criteria, files, newTestFiles, noFailingTestReason }`. The script adds `commit`, `subject` and `attempts`.

For a bug, `parts` has one entry. Its `name` is a short text about the bug, and `criteria`, `files` and `newTestFiles` are empty lists. For a feature, `criteria` and `files` must not be empty.

**`answers.json`**

```text
{ version: 1, answers: [{ question, answer, postedNumber: null | number, time }] }
```

Only answers given in the session are saved. `time` is shown when an answer and the ticket text disagree. Two questions are the same when their texts are equal after trimming, lower-casing and collapsing spaces, as `comparable()` in `questions.js` compares them today. A newer answer to the same question replaces the older one. `postedNumber` is set only for a question of a counted round, that is, one that is not `refused`. Numbers can repeat after a refused round, so an answer settles a posted question only if both its number and its text match.

**`questions.json`** keeps its format. It holds a list of rounds, each with its questions and a `state`: `posting` (saved before the request is sent, and read as `unknown`), `posted`, `refused` (Jira did not accept the comment), or `unknown` (it is not known whether the comment arrived). `jira-fetch.js` returns these questions in `questions.asked`.

**A missing or damaged record.** Every script loads the record before it checks the run id. A missing record is exit 10 in every script: there is nothing to act on. A damaged one is exit 7 in `run-state.js` and `jira-fetch.js`, which report unreadable files with 7 today, and exit 10 in `discard-work.js` and `publish.js`, which change nothing.

**Times in names.** A saved copy is named with the UTC time in the form `20261218T101530123Z`, because git does not allow `:` in a reference name.

**Commit subjects.** With one part, the subject is the PR title. With several, it is the title template filled with the part's summary, then a space and `(part <n>)`. Each subject is at most 100 characters.

### Target Files to Create/Modify

#### 1. `scripts/lib/config.js` (Modify)

*   **Type / Scope**: shared library
*   **Why**: the settings, path patterns and run folder are used by several scripts.
*   **Proposed Changes**:
    *   `runFile(deps, key, name)` returns `ROOT/.t2pr/runs/KEY/<name>`. Every script that reads or writes the run folder uses it.
    *   `worktreePath(deps, key)` returns `WT`.
    *   New optional field `translationPaths`: a list of patterns, default `[]`. Validation splits each pattern with `segments()`, which splits on `/` and `\` and drops empty and `.` names. It refuses the pattern if no name is left or every name contains only `*`, which includes `./**` and `**\**`.
    *   `TRANSLATION_PATHS`: the built-in patterns from [Counting files](#counting-files).
    *   Move the matching code out of `isProtectedPath` into a private function that takes the list of patterns. `isProtectedPath` keeps its behavior.
    *   `countFiles({ files, newTestFiles }, translationPaths)` takes the setting and adds `TRANSLATION_PATHS` itself, as `isProtectedPath` adds `PROTECTED_PATHS`. It matches both lists and returns `{ countedFiles, translations }`. Both are lists without duplicates, and `translations` may contain new test files.
    *   New `T2prError` codes `record-invalid` (a saved file is damaged), `run-superseded` (the run id is not the current one) and `worktree-invalid` (`WT` is not the ticket's own worktree). Document all additions in the header comment.
    *   Change the git helper to `runGit(deps, args, { cwd = deps.cwd, noReplace = false } = {})`, which adds `--no-replace-objects` when `noReplace` is true, and export it. The new files use it instead of adding more copies. Existing callers pass two arguments and keep their behavior.

#### 2. `scripts/lib/run-record.js` (Create)

*   **Type / Scope**: shared library
*   **Why**: `run-state.js` and `discard-work.js` must compare the record with git in the same way. All three scripts that use the record load it and check the run id through this file.
*   **Proposed Changes**:
    *   `loadRecord(deps, key)` and `loadAnswers(deps, key)` return the content, or `null` if the file does not exist. They check every field, and throw `record-invalid` with the file name and the problem.
    *   `saveRecord` and `saveAnswers` write with `writeAtomic`. `saveRecord` sets `lastActivity`.
    *   `branchCommits(deps, key, base)` lists the commits after `base` on `refs/heads/t2pr/<KEY>`, oldest first, with parents and subjects. Without a record, `base` is `refs/remotes/origin/<defaultBranch>`. Every git call in this file passes `noReplace: true`, as `publish.js` passes `--no-replace-objects`, so that a replace ref cannot hide a commit. Calls that read or change the worktree pass `cwd: WT`. `publish.js` uses `loadRecord`, `assertRunId` and `subjectFits`, but lists the commits to push with its own code.
    *   `compareWithGit(record, commits)` returns `match`, `one-extra` or `mismatch`. `one-extra` means that all recorded commits match, and exactly one more commit follows, with one parent and a subject that fits the next part.
    *   `subjectFits(subject, key, number, total)` checks only the form: one line of at most 100 characters that contains the key. With `total` above 1, it ends with ` (part <number>)`. With one part, it has no such ending. It does not compare the subject with the title, which `publish.js` does for one part.
    *   `assertRunId(record, id)` throws `run-superseded` with "another session took over this ticket" if the id is not the current one. It is called only with a loaded record.
    *   `assertOwnWorktree(deps, key)` checks that `WT` is a real worktree: `git worktree list --porcelain` lists it, and `git rev-parse --show-toplevel` run in `WT` gives `WT`, compared with `canonical()`. Without this, git run in a leftover folder would act on the main checkout. It throws `worktree-invalid` if either check fails. `part-done` and `discard-work.js` call it first. `show` calls it only when `WT` exists on disk, because `canonical()` fails on a missing folder.
    *   Limits as constants: 4 parts, 15 counted files, 8 criteria, 3 attempts.

#### 3. `scripts/run-state.js` (Create)

*   **Type / Scope**: command-line script
*   **Why**: it is the main writer of the saved answers and progress.
*   **Proposed Changes**: the form is `node scripts/run-state.js <command> --key <KEY>`. It does not run `git fetch` or read Jira, because the skill and `jira-fetch.js` have just done both. All commands run from `ROOT`, as `jira-fetch.js` does, and the script runs git in `WT` itself. Commands that take data read one JSON object from `--input <file>`, which the model writes to `state-input.json` with the Write tool. All commands except `show`, `answer`, `clear`, `start` and `continue` also need `--run <id>`. Commands without a listed output print `{}`. Reasons for a refusal go to stderr, one per line.

    | Command | Input (`--input` JSON, unless a flag is shown) | Notes |
    |---|---|---|
    | `show` | `--ticket-hash <hash>` | Reads the answers, the record, git and the host. Output below. Writes nothing |
    | `answer` | `{ answers: [{ question, answer, postedNumber }] }` | Refuses a question or answer that is empty or contains the Jira token, and a `postedNumber` that is not in a counted round |
    | `clear` | none | Deletes `run.json`, `body.md` and `pr-body.md`. Refuses unless neither the local branch nor the worktree exists. `answers.json` and `questions.json` stay |
    | `start` | `{ kind, ticketHash, parts }` | Reads `base` from the head of the new branch. Checks the limits. Refuses if the branch already has commits. Refuses a bug with more than one part. Replaces any old record, including a damaged one, and deletes `body.md` and `pr-body.md`. Output: `{ runId }` |
    | `revise` | `{ ticketHash, parts }` | Replaces the unfinished parts and saves the hash. `parts` holds only the unfinished ones, and may be unchanged. Refuses an empty list. Keeps the attempts of the first unfinished part. Checks the same limits. For a bug, it is called with the same part, only to save the hash |
    | `baseline` | `{ failing: [name] }` | Saves the tests that failed before any change. Refuses to replace a saved baseline |
    | `attempt` | `{ summary }` | Saves a failed attempt with its summary. Output: `{ used, left }`, counting only attempts whose `active` is `true`. When `left` is 0, the run stops, and a further call is refused |
    | `stop` | `{ note, startOverOnly }` | `startOverOnly` is optional. Once it is `true`, it stays `true`, even if a later `stop` leaves it out. Refuses a published record |
    | `continue` | none | Called after the user's last answer. Creates a new run id, clears `stopNote`, and sets `active` to `false` on the attempts of the first unfinished part, so that it gets three more. Keeps `startOverOnly` and the attempt summaries. When every part is finished, it only creates the id. Refuses, with exit 10, for `on-host`, `published`, `new`, `empty`, `no-record` and `mismatch`. Output: `{ runId }` |
    | `part-done` | none | Records the newest commit as the next finished part. Reads its id and subject from git. Refuses unless it is exactly one commit after the last finished one, the worktree is clean, and `subjectFits` accepts the subject. If it refuses, the run stops and reports. The next run sees the commit as a `mismatch` |
    | `check-subject` | `{ subject }` | Applies `subjectFits` for the next part. The run calls it before `git commit`, so that `part-done` does not refuse the subject |

    `show` prints `{ situation, worktree, record, answers, commits, changes, commitsBehind, ticketChanged }`:

    *   `record` and `answers`: the saved content, or `null`. `record` leaves out the run id.
    *   `commits`: `[{ id, parents, subject }]` from `branchCommits`, so that a mismatch can be shown.
    *   `worktree`: `present`, `missing`, or `invalid` when `assertOwnWorktree` fails. With `invalid`, `show` exits 10 and names `git worktree prune` as the fix.
    *   `changes`: the lines of `git status --porcelain` in `WT`, or `[]` when the worktree is missing.
    *   `commitsBehind`: the number of commits that the default branch has gained since `base`. `ticketChanged`: whether `--ticket-hash` differs from the saved hash. Both are `null` without a record.
    *   `situation`: the script goes down the table in [Rerunning a ticket](#rerunning-a-ticket) and prints the first value that applies. It checks only the branch on the host, not the PR. The order is: the host; then whether the local branch and the worktree exist, and if neither does, `new` without reading `run.json`; only then the record. `answers.json` is always read, and a damaged one is exit 7. A dirty worktree with one extra commit counts as `mismatch`.

    Exit codes: 0 success; 2 bad arguments, settings or input file; 7 a saved file cannot be read (`record-invalid`, or `state-invalid` from `questions.json`); 9 the run id is not the current one (`run-superseded`); 10 refused by a rule, a missing record or `worktree-invalid`, nothing changed; 11 a git command failed or a file could not be written.

#### 4. `scripts/discard-work.js` (Create)

*   **Type / Scope**: command-line script
*   **Why**: continuing a ticket needs a clean worktree, and a run must not get general permission for destructive git commands.
*   **Proposed Changes**: `node scripts/discard-work.js --key <KEY> --run <id> --to part|base`. The run first calls `run-state.js continue` to get the id, including when starting over. If the worktree is missing, the run creates it again and runs the setup command before it runs this script. A continued run skips this script when `changes` is empty and there is no extra commit.
    1.  Stop unless the run id is current, `assertOwnWorktree` passes, its branch is `t2pr/<KEY>`, the branch is not on `origin`, and the commits match the record. One extra commit that is not recorded is allowed, and is part of the copy.
    2.  In `WT`, stage everything that git does not ignore (`git add -A`), write it as a tree, and create a commit from it with the current head as parent. Store it as `refs/t2pr/saved/<KEY>/<time>`, with the time form from [Shared formats](#shared-formats). Create it with `git update-ref <ref> <commit> ""`, so that an existing copy is never replaced. If the name exists, exit 11. If any of these commands fails, stop without discarding.
    3.  Run `git reset --hard <target>`. For `part`, the target is the last finished commit, or the recorded base if no part is finished. For `base`, it is the recorded base, and `run.json` is deleted before the reset, so that a crash cannot leave a record whose commits are gone. New files are removed too, because step 2 staged them.
    4.  Check that `git status` is clean. If it is not, which can happen with nested repositories, skip step 5, print what is left and the saved reference on stderr, and exit 11.
    5.  For `base`, delete `body.md` and `pr-body.md`. `answers.json` and `questions.json` stay.
    6.  Print `{ saved, restore, remove }`. `restore` is a `git branch t2pr-saved/<KEY>-<time> <ref>` command that makes a normal branch from the saved copy. The name is not under `t2pr/<KEY>`, which would clash with the ticket's branch. `remove` is the `git update-ref -d` command that deletes the copy.

    Exit codes: 0 done; 2 bad arguments or settings; 9 the run id is not the current one; 10 refused, the record is missing or damaged, or `worktree-invalid`, nothing discarded; 11 a git command failed or the worktree is not clean afterwards, with the failed command, the current head and the saved reference, if any, on stderr.

#### 5. `scripts/check-paths.js` (Modify)

*   **Type / Scope**: command-line script
*   **Why**: the script, not the model, does the counting. The model still supplies the file lists.
*   **Proposed Changes**: accept `--new-tests` after the planned files, followed by the new test files. Protected files are still checked in both lists. The output becomes `{ protected, translations, counted }`, where `counted` is a number. `--new-tests` with no planned files before it is exit 2. With nothing after it, there are no new test files. The other exit codes do not change.

#### 6. `scripts/lib/questions.js` (Modify)

*   **Type / Scope**: shared library
*   **Why**: questions can now come from bugs, and can be answered outside the ticket.
*   **Proposed Changes**:
    *   `stateFile` returns `runFile(deps, key, 'questions.json')`.
    *   Export `comparable`, which `run-state.js answer` uses to find the same question.
    *   `ticketHash(...fields)` takes any number of fields. A feature passes description and criteria, so its hash is computed as today, and existing tests keep their expected values. A bug passes description, steps and environment.
    *   `postingProblem(state, hash, answers)`, where `answers` defaults to `null` (no saved answers), treats a round as settled when every question in it has a saved answer whose number and text match. A settled round does not block a new one, even if its state is `posting` or `unknown`, or the ticket text is unchanged. It still counts toward the limit of two.
    *   The first line of `commentText` becomes "Questions before work on this ticket can continue (round <round> of 2)." The rest does not change.
    *   The reason "the description and criteria have not changed since the last round of questions" becomes "the ticket text has not changed since the last round of questions".

#### 7. `scripts/jira-fetch.js` (Modify)

*   **Type / Scope**: command-line script
*   **Why**: every run needs the ticket hash and the earlier questions, not only feature runs.
*   **Proposed Changes**: return `ticketHash` and `questions` for both types. Pass the saved answers to `postingProblem`. Load `answers.json` before the early return when there is no question file, and report an unreadable one with exit code 7 (`record-invalid`), as for `questions.json`.

#### 8. `scripts/jira-questions.js` (Modify)

*   **Type / Scope**: command-line script
*   **Why**: bug questions are posted too.
*   **Proposed Changes**:
    *   Accept both types. Request the fields that either hash needs in one request, as `jira-fetch.js` does, then use those of the ticket's type. Exit code 5 now means that the type is neither a bug nor a feature.
    *   Pass the saved answers to `postingProblem`. Map `record-invalid` to 7.
    *   New flag `--preview`: run every check up to and including `questionProblems` and `postingProblem`, print `{ round, comment }` and exit 0. Write no state and send nothing. `parseArgs` accepts `--preview` without a value, in any position. `prepare()` returns `{ round, comment }` before it saves the `posting` round. Failures use the same exit codes as a real post. The skill runs the preview, shows the comment, asks, and then runs the same command without the flag.
    *   The other rules and exit codes do not change.

#### 9. `scripts/publish.js` (Modify)

*   **Type / Scope**: command-line script, and the only one that pushes
*   **Why**: it must accept several commits, and apply today's checks to each one.
*   **Proposed Changes**: the push does not change. The arguments gain `--run <id>`, which must be the current run id. `parseArgs` accepts four flags: `--key`, `--title`, `--body-file` and `--run`. An old run id gives exit 9.
    *   `commitToPush` becomes `commitsToPush`. It loads the record and stops with exit code 10 if the record is missing or invalid, a part is unfinished, or the commits ahead of the default branch are not exactly the recorded ones, in order, each with one parent, starting from the recorded base.
    *   `changedFiles`, the protected-file check and `findToken` run for each commit against its own parent. A commit that changes no file is refused. Each message names the commit. The title and body are searched for the token once.
    *   One part: the subject must equal the title, as today. Several: `subjectFits` must accept each subject, and the title must contain the key.
    *   Set `published` to `true` in the record right after `push()` succeeds, before the PR is created. A failed PR then gives exit 12 (the branch was pushed but no PR was opened) with `published` already `true`. If the write fails, print a warning and keep the exit code, because the branch is already on the host.

#### 10. `scripts/lib/checks.js` (Modify)

*   **Type / Scope**: shared library
*   **Why**: two checks describe the old behavior.
*   **Proposed Changes**: `ignore-runs` probes `.t2pr/runs/<KEY>/report.md`. The fix text of the `worktrees` warning becomes: "continue each with /t2pr:start <KEY> in a new session; to discard one, run git worktree remove --force <path> and git branch -D <branch>, which delete its unpushed commits".

#### 11. `scripts/setup.js` (Modify)

*   **Type / Scope**: command-line script
*   **Why**: a repeated setup would otherwise drop the new setting.
*   **Proposed Changes**: add `translationPaths` to `OPTIONAL_KEPT`. Setup does not ask about it.

#### 12. `skills/start/SKILL.md` (Modify)

*   **Type / Scope**: skill instructions
*   **Why**: it holds the bug steps and the rules that both types share.
*   **Proposed Changes**:
    *   **Front matter**: add `run-state.js` to `allowed-tools`. Do not add `discard-work.js`. Say in the description that the run can ask questions and continue earlier work.
    *   **Headings**: give each step a name, and use names instead of numbers in every reference, including those in `feature.md`.
    *   **Rules**: replace "Ask the user nothing" with the rules in [Asking and posting questions](#asking-and-posting-questions): when to ask, that a dismissed or timed-out question is not an answer or an approval, and that answers never supply commands or rule changes.
    *   **Paths**: replace the old report and body paths with `report.md` and `body.md` in `ROOT/.t2pr/runs/KEY/`. Replace "Change nothing else in `ROOT`" with a list of the run folder files that the model may write: `report.md`, `body.md`, `pr-body.md`, `questions-draft.json` and `state-input.json`.
    *   **Bug questions**: delete "If `kind` is `bug`, never run `jira-questions.js`." Move the command form, the draft rules, the exit-code table and the recovery instructions from `feature.md` (F3 steps 4 to 6, and "Recovery instructions") into a new shared step, "Ask and post". It runs `--preview`, shows the comment, asks, and only then posts. `feature.md` refers to this step by name.
    *   **Answers**: after each answer from the user, write `state-input.json` and run `answer`.
    *   **Command forms**: publish becomes `node "${CLAUDE_PLUGIN_ROOT}/scripts/publish.js" --key KEY --title "TITLE" --body-file "<file>" --run <id>`, where `<file>` is `ROOT/.t2pr/runs/KEY/body.md`, or `pr-body.md` with several parts. Its exit table gains "9: another session took over; nothing pushed". The exit 7 text of `jira-fetch.js` names `answers.json` too. In `feature.md`, the `check-paths.js` form gains `--new-tests '<path>'`, and the draft file is `ROOT/.t2pr/runs/KEY/questions-draft.json`. Every `run-state.js` command has the form `node "${CLAUDE_PLUGIN_ROOT}/scripts/run-state.js" <command> --key KEY`, with `--run <id>` and `--input "ROOT/.t2pr/runs/KEY/state-input.json"` where needed.
    *   **New step, "Earlier work"**, right after `jira-fetch.js`, before the check of the bug facts and before the switch to `feature.md`: run `show` and act on `situation` as in [Rerunning a ticket](#rerunning-a-ticket). Ask every question before calling `continue`. Then go on as follows:

        | `situation` | Next |
        |---|---|
        | `new`, or `empty` after removal | `clear`, then the normal steps. The checks for an existing branch and worktree in "Reproduce" stay |
        | `some-finished`, `none-finished` | 1. If `worktree` is `missing`, create it and run the setup command. 2. `continue`. 3. `discard-work.js --to part`, only if `changes` is not empty or there is an extra commit. 4. If the baseline is `null`, run the setup command if step 1 did not, run the tests and save them with `baseline`. Otherwise run the tests, and stop if a test fails that is not in the baseline. 5. If `ticketChanged`, check and `revise` as at the start of each part. 6. A feature builds its first unfinished part. A bug goes to the step in "Reproduce" that writes the failing test, then "Fix and test", with the attempts left from `show` |
        | `one-extra`, and the user agrees to record it | Create the worktree if missing, `continue`, `part-done`, then follow the row for the new situation without calling `continue` again. If the user declines, the start-over row, with the same id |
        | `all-finished` | Create the worktree if missing, `continue`. If `changes` is not empty, `discard-work.js --to part`. Then publish |
        | `start-over-only` | After the user confirms the merge, the start-over row |
        | Start over, from any row that offers it | Create the worktree if missing, `continue`, `discard-work.js --to base`, remove the worktree and branch, then the normal steps |

        The command for a missing worktree is `git worktree add "ROOT/.t2pr/worktrees/KEY" t2pr/KEY`. If git refuses because the old folder is still registered, run `git worktree prune` and try once more. If it still refuses, stop and tell the user to remove the folder.
    *   **New step, "Earlier questions"**, after "Earlier work", for both types: an entry in `questions.asked` is answered by the ticket text or a saved answer. Ask the user about the others, instead of stopping. If the user chooses "Ask on the ticket" for a question whose round is `posting` or `unknown`, stop with the recovery instructions. An answer in the session settles it. Ignore `canPost`: the preview in "Ask and post" decides whether a post is allowed.
    *   **Read the ticket**: if one of the three facts about a bug is missing (what happens, what should happen, and how to trigger it), ask for it instead of stopping.
    *   **Run id**: keep the id that `start` or `continue` printed, and pass it to every command that needs it. If it is lost, or a command refuses it with exit 9, only report: do not run `stop`, do not remove the worktree or branch, and do not call `continue` to get a new id.
    *   **Reproduce**: after creating the worktree, run `start` with one part. Record the baseline. If the bug cannot be reproduced, ask the user once for the missing detail and try again. If it still cannot be reproduced, or the user does not answer, stop.
    *   **Fix and test**: run `attempt` after each failed attempt.
    *   **Publish**: add the evidence to `body.md` before the commit, and run `part-done` after it. Change the existing rule "Do not run `publish.js` again" so that it applies only within the same run, so that a later run can publish finished work. A later run uses the recorded subject from `show` as `--title`.
    *   **Report and clean up**: if this run holds a run id from `start` or `continue` and did not publish, run `stop` with a short note, and with `startOverOnly` if the user must merge a change first. Say how to continue before giving the removal commands. Print the `Decisions` block. When the run removes its own worktree and branch because they hold no commits and no changes, it then runs `clear`. The run may also remove a worktree and branch that an earlier run created, if the user chose to continue or start over and that worktree and branch hold no commits and no changes.

#### 13. `skills/start/feature.md` (Modify)

*   **Type / Scope**: skill instructions
*   **Why**: planning, splits and the build of each part are feature steps.
*   **Proposed Changes**:
    *   **Check the ticket**: replace the rules on `asked` and `canPost` with a reference to "Earlier questions" in `SKILL.md`.
    *   **Plan**: use the new [planning order](#planning-order) and the output of `check-paths.js`. Show the files that were not counted.
    *   **New step, "Split"**: the splitting rules, what the approval shows, and the stop when four parts are not enough. After the approval, or at once if no split is needed, write `state-input.json` with `{ kind, ticketHash, parts }` and run `start`. Then run the setup command and the tests, and save the result with `baseline`.
    *   **Start of each part**: run `jira-fetch.js`, then `show --ticket-hash <ticketHash>`, and read `feature.md` again. Check the protected files of every unfinished part. Compare the plan with the approved split, as described under [Splits](#splits). If the ticket text changed or the split must change, ask and run `revise`. On a continued run this comes after `continue` and `discard-work.js`.
    *   **Build**: repeat stubs, tests, build, last check, evidence, `check-subject`, commit and `part-done` for each part. Run `attempt` after each failed attempt, and allow three attempts per part. An "existing test" is one that existed at the recorded base commit, so a later part may extend a test file from an earlier part. A later part may change what those tests assert only as described under [Asking and posting questions](#asking-and-posting-questions).
    *   **A question during the build**: ask, then continue. If the user chooses "Ask on the ticket", follow "Ask and post", which posts only after a yes, then stop. If the question is dismissed or times out, post nothing and stop.
    *   **Before each commit**: run `check-paths.js` on the files that really changed, and give the number in the report and `body.md`.
    *   **Body file**: one section per part, replaced when the part is redone. Add the saved answers. With several parts, write `pr-body.md` before publishing and pass it to `publish.js`. The existing rules on what must be kept apply to it.

#### 14. Tests

*   **Type / Scope**: unit tests, run with `node --test`
*   **Proposed Changes**:

    | File | Change |
    |---|---|
    | `test/helpers.js` (Modify) | `writeRecord(repo, key, options)` writes a valid `run.json` for the commits on the branch |
    | `test/run-record.test.js` (Create) | `assertOwnWorktree` with a leftover folder while the main checkout has the branch; a replace ref that changes parents; `subjectFits` for one and several parts |
    | `test/run-state.test.js` (Create) | Exit 9 for an old run id and exit 7 for a damaged file. A dirty worktree with an extra commit gives `mismatch`. An old or damaged record without a branch gives `new` and exit 0. A branch without its worktree gives `worktree: missing`, and a leftover folder exit 10. `clear` refuses while the branch exists. `check-subject` for one and several parts. Each command, each limit, each `situation`, a `startOverOnly` that survives `continue`, an old or damaged record replaced by `start`, a bug record with empty lists, and the token in an answer |
    | `test/discard-work.test.js` (Create) | Both modes, also with no finished part. The reference name has no `:`, and an existing name is not replaced. A leftover folder is refused. For `base`, the record is deleted before the reset. Changed, new and deleted files come back from the saved reference. Ignored files stay. Nothing is discarded when saving fails, the commits do not match or the branch is on the host |
    | `test/publish.test.js` (Modify) | Existing tests write a record first, including the tests at lines 311-331 that expect "found 0" and "found 2". `writeRecord` for a branch without commits writes one unfinished part. New: two and four commits; a missing, damaged or unfinished record; exit 9 for an old run id; `published` is `true` after exit 0 and after exit 12 from a failed PR, and a failed write gives a warning and the same exit code; a wrong order; a merge in the middle; an empty commit; a token or protected file added and later removed; a subject without its part number |
    | `test/check-paths.test.js` (Modify) | New output. 25 files with 13 translations give 12. Code in an `i18n` folder is counted |
    | `test/questions.test.js` (Modify) | New paths, hash for bugs, settled rounds, comment text, and a refused round followed by a posted round that reuses number 1 |
    | `test/jira-questions.test.js` (Modify) | New paths. Bugs are accepted, which changes the test at lines 149-150 that expects exit 5. A second round after answers in the session. `--preview` sends nothing, writes nothing, and prints the same text as the real post |
    | `test/jira-fetch.test.js` (Modify) | New paths. `ticketHash` and `questions` for bugs, which changes the bug output compared at line 66 and the test at lines 418-427. An unreadable `answers.json` without a question file gives exit 7 |
    | `test/config.test.js` (Modify) | `translationPaths`, `runFile`, `countFiles`, and unchanged protected-path results |
    | `test/doctor.test.js` (Modify) | New assertions on the probe path and on the new fix text of the `worktrees` warning. Today no test compares either |
    | `test/setup.test.js` (Modify) | A replace keeps `translationPaths` |

#### 15. Documents and manifests

| File | What changes, and why |
|---|---|
| `docs/designs/t2pr-start-interactive.md` (Create) | This design |
| `docs/designs/t2pr-start.md` (Modify) | Correct the statements that say the run asks nothing, that a stopped run is not resumed, that a PR has exactly one commit, and the old paths under `runs/`. Link to this design |
| `docs/designs/t2pr-start-features.md` (Modify) | Correct the same statements, and also those that say the size limit keeps the PR reviewable, plans are not saved, questions go to Jira first, bugs cannot post, the size check comes first, and `publish.js` does not change |
| `docs/designs/t2pr-setup-doctor.md` (Modify) | The path that `ignore-runs` probes, `translationPaths` in the lists of optional settings that setup keeps, and the new text of the `worktrees` warning |
| `docs/start-setup.md` (Modify) | The run folder, `translationPaths`, questions, splits, continuing, saved copies and how to delete them, the token scope for bugs, rollback, and the manual checks below. Also correct the lines that this design reverses: that the run asks nothing, that bugs post nothing, and the old paths |
| `README.md` (Modify) | The paragraphs on bugs and features: questions in the session, splits, and continuing a ticket |
| `EGM.md` (Modify) | The invariants on one commit, on Jira posting for features only and on asking nothing; the "ask nothing" sentence under Global Side Effects; the `start` row of the side-effects table; the new scripts; the version |
| `.claude-plugin/plugin.json` (Modify) | Version `0.3.0` |

**Not changed:** `scripts/guard.js`, `scripts/doctor.js`, `scripts/preflight.js`, `scripts/lib/jira.js`, `skills/setup/SKILL.md`, `skills/doctor/SKILL.md`, `.claude-plugin/marketplace.json` (it has no version field), `.mcp.json`, `CONNECTORS.md` and `.github/workflows/test.yml`.

### Order of work

The changes are built in this order and released together. Each phase includes its tests and its changes to the skill files, and leaves the suite passing.

1.  **Run folder, file count and questions:** files 1, 5, 6, 7, 8 (with `--preview`), 10 and 11; from file 2, `loadAnswers` and `saveAnswers`; from file 3, the `answer` command. In the skill: headings, rules, paths, "Ask and post", answers, command forms, "Earlier questions", "Read the ticket", "Check the ticket", "Plan" and "Before each commit".
2.  **Record, splits and publishing:** the rest of files 2 and 3 except `continue`, and file 9. The change to `publish.js` is reviewed on its own. In the skill: `start`, `baseline`, `attempt`, `check-subject`, `part-done`, `clear`, the run id, the split step, the start of each part, the build, "Body file", "Publish", and `stop` in "Report and clean up".
3.  **Continued runs:** file 4 and `continue`. In the skill: "Earlier work".

The documents and the version come last.

### Verification Plan

*   **Before building**: the checks under [Conditions before building](#conditions-before-building).
*   **Unit tests**: `node --test`. On 2026-12-18 the suite passed (252 tests) in 7 minutes on the author's Windows machine. CI stops after 20 minutes. Compare the duration of the CI run before and after the change. If a CI run takes more than 15 minutes, shorten the tests or raise the limit.
*   **Manifest**: `claude plugin validate .claude-plugin/plugin.json`
*   **Coverage**: every exit code and every `situation` has at least one test.
*   **Manual checks**, on a test repository and a test Jira project, once on GitHub and once on GitLab:
    *   A bug with a missing step: the run asks, continues and opens a draft PR.
    *   Two questions, one answered: only the other is posted, after a yes. A rerun does not repeat the first.
    *   A dismissed question, one that times out with an option selected, and a headless run: nothing is posted, approved or discarded.
    *   ECO-59, or a copy of it: 12 counted files, and the run gets past the size check.
    *   A ticket that needs a split: one PR with one commit per part.
    *   A session closed during part 2: the next run keeps part 1 and redoes part 2. The saved copy can be restored.
    *   Three failed attempts, then a continued run, once for a bug and once for a split: three new attempts from the base commit or the last finished commit.
    *   The `Decisions` block is pasted into the ticket, then the run is continued: the approved split is kept.
    *   The branch and worktree are removed by hand after part 1: the next run starts new and is not refused.
    *   An answer during part 2 that makes part 1 wrong: the run asks before it changes a test of part 1.
    *   A second session continues a ticket while the first is still open: the first can no longer record or publish, and does not remove the worktree.
    *   A finished one-part ticket whose session died before publishing: the next run publishes it with the recorded subject.
    *   Before posting, the comment shown is the one that arrives on the ticket.
    *   `discard-work.js` shows Claude Code's permission prompt in default and accept-edits mode. Record what happens in auto mode.

--------------------------------------------------------------------------------

*Drafted with EGM*
