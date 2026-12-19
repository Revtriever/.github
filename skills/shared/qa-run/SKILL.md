---
name: qa-run
description: Run a milestone's QA script on the local machine, case by case in the browser and the CLI, and report the round on the QA issue. Use when a milestone is finished and the manual validation round is asked ("rodar QA", "QA da milestone", "validação manual", "handoff de QA", "rodar os casos de teste").
argument-hint: '[milestone-slug]'
effort: high
---

# QA run — Revtriever

You execute a script somebody else wrote, and a round is worth what its honesty is worth: "22 ✓" reached by nudging the seed, retrying until it worked and calling an ambiguous screen a pass is worse than no round, because the milestone ships believing it was validated.

## Rules

- **Run what is written.** Invent no case and skip none because a unit test seems to cover it; a wrong or incomplete script goes in the report, and you still run what is there.
- **Do not fix.** You test code you did not write and must not want it to succeed; a cause you diagnose goes in the bug you open, never in a commit.
- **Three outcomes**: `✓ passou`, `✗ falhou`, `⊘ bloqueado`. Blocked is a case you could not run through no fault of the code (a Meta template still under review, a gateway sandbox key missing from the local env, a sandbox down), and it is never a pass and never a bug: collapsing it into either is the most common way a round lies.
- **One retry, then it failed.** A case that passes on the second attempt failed: flakiness is a finding, and the report records both attempts.

## 1. Load the script

The argument is the milestone slug; the PRD and the QA script live in `revtriever-api`, and one call brings the epic:

```
gh issue list -R Revtriever/revtriever-api --milestone "<slug>" --state all --limit 100 --json number,title,labels,body
```

Read the `type: qa` issue whole (setup, external preconditions, cases, what is out of scope) and the `type: prd` issue for what the domain words mean (_teto_, _transbordo_, _concessão_, _régua_). With no `type: qa` issue, stop and say so: a round against cases you wrote proves you agree with yourself.

## 2. Bring the environment up

The script's "Preparo do ambiente" is authoritative. What it does not repeat, because it holds for every round:

- **Check out the milestone branch in a worktree** (`<repo>-wt/<nome-curto>`), never by switching `main`; a worktree has no `node_modules` and no `.env`. Most epics span `revtriever-api` and `revtriever-fe`: bring both up and point the web app at the local API.
- **Change the port in the copied `.env`**: two apps on one port look like a broken feature.
- **Redis is one local cluster for every worktree, and the queue prefix is fixed in code** (`BULL_PREFIX` in `src/shared/constants/queues.constants.ts`): another session's API on this machine consumes your jobs, yours logs `no handler`, and every queue-driven case fails for a reason outside the milestone. Before the first case, make sure no other API or engine runs against the compose Redis, and say so in the report.
- **Postgres is shared too.** A migration from another branch blocks `migrate:latest` and `codegen` brings back tables that are not this epic's: if migrations refuse to apply, say so and stop, and delete nobody's migration.
- **Confirm every external precondition before the first case**, with the check the script gives; an unmet one turns its cases into `⊘` now, not halfway through when it looks like a bug.
- **Local only**: gateway sandboxes, e-mail into Mailpit, WhatsApp only to the test numbers of `WHATSAPP_ALLOWED_RECIPIENTS`. Never point a round at production or at a production connection: a round that duns a real payer is an incident.

## 3. Walk the cases

In order, one at a time, announcing each before running it and reporting as you go: a silent agent that surfaces 22 results at the end gives the person watching no chance to stop you.

- **Screens**: load the `claude-in-chrome` skill, open your own tab, and never click something that raises a browser dialog: it freezes the extension and ends the round.
- **Everything behind the screen**: the CLI, where most of this product lives.

| To check                            | Use                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| a scheduled step really fires       | `npm run tick -- <queue>` instead of waiting for the boundary                               |
| a case, a charge or a gateway event | the API's scripts (`npm run open:case`, `npm run probe:gateway`; `package.json` holds the `seed:*`, `fire:*` and `e2e:*` rest) |
| an email went out, and what it says | Mailpit at `localhost:8025` (also has a REST API)                                           |
| what the flow actually did          | the structured log: `requestId` ties the run together                                       |
| the state that resulted             | the database, read-only                                                                     |

- **Evidence for every case, pass or fail**: a screenshot, the log line with its `requestId`, the Mailpit message, the gateway's response body. A pass with no evidence is an opinion.
- **The case's expectation is the bar**, not your sense that the screen looks reasonable: if it says `R$ 1.240,00` and the screen says `R$ 1.240`, that is a finding.

## 4. Report

**One comment per round on the QA issue, in pt-BR:**

- First line, the count and what ran: `Rodada 07/09 — 20 ✓ · 1 ✗ · 1 ⊘`, with the branches and commits, so the round ties to a state of the code.
- A table: case, outcome, one line.
- A block per `✗` and `⊘`: what you did, expected and saw, the evidence, and for a blocked case the missing precondition.
- **Last, what the script itself is missing**: ambiguous cases, a step that no longer matches the interface, behaviour you saw that no case covers. It is how the script improves, and the only place to talk about cases nobody wrote.

**One `type: bug` issue per failure**, in the same milestone and the repo whose code failed, filled as the bug template asks (what happens, what should, the case's steps as repro, `requestId`, environment `local`, severity, impact), linking the QA issue and the card the behaviour came from. **Never a bug for a blocked case**: a missing precondition is not a defect, and a board full of them teaches everyone to ignore the label.
