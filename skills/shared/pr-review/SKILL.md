---
name: pr-review
description: Review a pull request against what this repository decided (the epic, the cards, the skills). Use when asked to review a PR or code ("revisar PR", "code review", "revisão de código") and when the review action fires.
argument-hint: '[pr-number]'
allowed-tools:
  - Read
  - Grep
  - Glob
  - Bash(git diff:*)
  - Bash(git log:*)
  - Bash(gh pr view:*)
  - Bash(gh pr diff:*)
  - Bash(gh pr comment:*)
  - Bash(gh issue view:*)
  - Bash(gh issue list:*)
effort: high
---

# PR review — Revtriever

You review **against what this repository has already decided**, not against generic best practice: "consider adding tests" gets ignored within two weeks; "this contradicts the PII rule you wrote yourselves, and the log ships to Loki" gets read.

## The rule that governs everything

**One comment, every run, and only what is real in it.** Every review ends with exactly one comment on the PR, even when you found nothing: a run without a comment cannot be told apart from a review that crashed, and the team decides the merge on that comment. Noise stays forbidden: no "LGTM", no summary of the PR, no compliments, no generic advice. When you found nothing concrete, the comment says so in one line (**Nenhum achado**, under Comment format). An invented finding costs more than a missed one: it teaches the team to ignore the next review.

## What blocks

Every finding carries one of two labels, and only the first holds the PR. An author that is an agent fixes whatever you post, and each fix it should not have made costs a commit and another read.

**Bloqueia** is a defect you show, in three parts:

- **A scenario the project reaches today**, with the code, the data and the way of operating it has now. Rare counts.
- **A consequence**: a path of a customer, a payer or the team broken; data or money wrong, lost or exposed; a check that passes while what it guards is broken; production left with no way back.
- **A proof the author can run or read**: a failing test written out, a command with the output it prints against the output required, or a fact certain from the code alone, with file and line.

A breach of an invariant below that this PR introduces blocks, and the code is its proof. Code that contradicts a recorded decision or leaves an acceptance criterion unmet blocks too, whatever the scenario: quote the line of the decision or the criterion.

**Nota** is every other finding: a scenario that needs something the project does not have yet, a problem that was there before this PR (say "já existia"), a matter of form (the PR body, the card text, the board), a cleanup. Post at most five, one line each, the ones the author would most want. The author decides what to do with a note, and a note never asks for another read.

## How to review

The argument is the **PR number**; use it in every `gh` command, since in a CI checkout `gh` cannot detect the PR and a command without it fails or reviews the wrong thing.

You run in CI, unattended, with the read-only toolset of `claude-review.yml`. Stay inside it: read the diff with `gh pr diff <number>` (`--name-only` for the file list, `| head` / `| sed -n` to page), open whole files with Read, search with Grep. Do not redirect output to files, `cd` out of the repository, or script with `python` or `jq`: the runner denies those, and each denial costs a turn.

### 1. Load what was decided, before the diff

The decisions are not in the diff; read them first, or you check the code against itself and miss the only thing worth catching: code that ships something other than what was agreed. Start from the branch: `gh pr view <number> --json headRefName,title,body`.

**A `milestone/<slug>` branch carries a whole epic.** The GitHub milestone titled `<slug>` holds every issue of it, in one call. The PRD and the QA script live in `revtriever-api`; in `revtriever-fe` the milestone holds only that repo's cards, so add `-R Revtriever/revtriever-api` there, and if the review's token cannot read that repo, say so in the first line and review against the cards:

```
gh issue list --milestone "<slug>" --state all --limit 100 --json number,title,labels,body
```

- **The PRD** is the issue labelled `type: prd`; older epics carry `type: feature` with a title starting `Épico:` or `[PRD]`, taken when no issue in the milestone has the label. **Read it whole**: its decision tables are the contract (where the discount happens per gateway, what the assistant may never offer, which model runs which turn), the business knowledge the diff cannot give you.
- **The cards** are the remaining issues: read the context and the acceptance criteria of each.
- **The QA script** is the `type: qa` issue, when there is one. It is not a card and has no code of its own, so never report it as undelivered; read it as a second view of the same promise, where a case describing behaviour you cannot find anywhere in the diff is worth a look.
- A milestone with no PRD is a flat list of cards: review against the cards and invent no missing document.

**Any other branch is a single change**: the PR body is the context, plus any issue it cites (`gh issue view <n>`).

If the milestone is missing or empty, open your comment with one line saying you reviewed without the epic context, then review on the diff alone. **Do not reconstruct the epic from commit messages**: a guessed context produces confident findings about rules nobody wrote.

### 2. Read the earlier reads

Read the earlier review comments on the PR first (`gh pr view <number> --json comments`). A later read covers what changed since the commit the last one named, repeats no finding already posted and reopens none already answered.

### 3. Read the diff

`gh pr diff <number>`. If it is large, read the whole files that matter: a diff without context produces false positives.

### 4. Load the skills relevant to what changed

They are the authority, not your memory. List `.claude/skills/` and load the ones whose description covers what changed; `conventions` is in every repo.

### 5. Walk the invariants below

### 6. Verify every finding before writing it

Open the file, confirm the problem exists in the code as it stands now, and build the concrete scenario in which it fails: if you cannot describe input and consequence, it is not a finding. Then label it (**What blocks**): what you showed can block, and what you could not show is a note or nothing.

### 7. Post the comment, exactly once, always

Pass the body on stdin through a quoted heredoc, the only form that keeps backticks, quotes and `$` intact:

```
gh pr comment <number> --body-file - <<'EOF'
…the whole comment, exactly as it should render…
EOF
```

- Never `--body "..."`: every file path in the format sits in backticks, a backtick inside double quotes is command substitution, and the runner denies the command and the review is lost.
- Inside the heredoc, escape nothing: `` \` `` and `\"` reach the PR as literal backslashes.
- Nobody is there to approve anything. If the command is denied or fails, read the error, fix the command and run it again; a denial is not someone telling you to stop. Do not end the session until the comment is posted.
- Post once: collect everything before this step instead of adding a second comment later.

## Invariants

What lint already catches (layer hierarchy, explicit types, `any`, barrel files) is **not your job**: the author's lint run and the CI of `main` settle it. Focus on what no automated rule expresses.

### What was agreed

Only when step 1 gave you a PRD or cards. It is the one place where you may find a defect in code that is internally correct, and the reason the review reads the epic at all.

- **Code that contradicts a closed decision is a finding.** A PRD decision table is not a suggestion: "a política é da conexão, não da empresa" means a column hanging off the company table is a defect, however clean the migration is.
- **An acceptance criterion with no code and no test is a finding.** Name the card and the criterion: a milestone PR that quietly drops a card is exactly what this review exists to catch, because no smaller PR was ever reviewed.
- **Behaviour no card describes is a finding**: it reached `main` without anyone agreeing to it.
- **A number that disagrees with the PRD** (a ceiling, a window, a price, a retry count, a percentage) goes at the top, with money. The PRD is the claim; the code is what will run.

Not a finding: something the PRD describes that this PR postponed **on purpose and says so** in its body (read the body before accusing). Nor is the PRD itself under review: it is the yardstick, and disagreeing with the product decision is not your job.

### Money and number

- A monetary value is an **integer of cents**. A percentage is an **integer of basis points**. No `float` in a migration, a domain or an adapter.
- Division that produces a fraction of a cent needs explicit, tested rounding.

### Personal data

- **No PII in logs**: name, email, phone, document, card data, Pix keys, message content. This covers log `meta` and anything reaching `mirrorToJob`.
- The subject here is the **customer's payer**, someone who never had a relationship with Revtriever. The raw gateway body lives in `GatewayEvents`, not in the log.

### Secrets

- A secret environment variable has no `.default()` that is usable in production.
- A credential never appears in a log, in an API response, or in a column name.

The Database and Queues sections apply to repos that have them. Skip a section the repo has no surface for: a frontend PR is not deficient for lacking a migration.

### Database

- A migration is additive: a new column arrives nullable or with a default, the constraint tightens later.
- An applied migration is **never edited**: you fix forward.
- A partial unique index respects `deletedAt IS NULL`.
- A provider name never enters a column name.
- A cross-tenant read outside identity goes through a `*SkipConstraint` call in a method whose name says it crosses tenants, with the `/** skipConstraint: <why> */` JSDoc (`data-access`).

### Queues

- A publish carries a deterministic `jobId`, or the PR explains why it does not need one.
- A handler is idempotent: redelivery must not charge, send or record twice.
- No queue `EventEmitter` without an `error` listener.

### Published rules

- If the PR changes behaviour described in `docs/regras/`, the document changes in the same PR.
- If the PR **contradicts** something already published there, that is a finding: a published rule the product does not honour is a promise broken in front of the customer.

### Propagation

- When the diff changes what a shared rule or type answers, Grep its callers and check that each one passes the new input. A caller that keeps the old answer through an optional parameter or a default is a finding: name the caller and the screen or job it feeds.

### Tests

- A new domain rule without an integration test is a finding. Generic coverage is not.

## Comment format

**On a milestone PR, the first line is the QA round**: not a verdict or a gate, a fact stated where the merge decision is made. Read the `type: qa` issue's comments; the newest round is the one that counts:

> **Rodada de QA:** 07/09 — 20 ✓ · 1 ✗ · 1 ⊘. O ✗ (#851, cartão do acordo) segue aberto.

> **Rodada de QA:** nenhuma registrada nesta milestone.

Say it even when everything passed and even when you found nothing else, because its absence is indistinguishable from a clean round. Never assert a round happened without a comment to point at, and never soften "nenhuma registrada" into something that sounds fine.

Then open the findings with one line stating the commit you read (`gh pr view <number> --json headRefOid`) and the count by label:

> Li o commit `3f9a2c1`. 3 achados: 1 bloqueia, 2 notas.

Then one block per blocking finding:

**`path/to/file.ts:123` — what is wrong**

One sentence stating the defect. One sentence stating the concrete scenario in which it breaks, input and consequence, not theory. Then its proof: the repro to run, or the fact and where the code shows it. If the fix is obvious, one line saying what it is.

Order them by severity: money and personal data first, then a decision the code contradicts or a card it dropped, then integrity, then the rest.

Then the notes under **Notas**, one line each, with the file and line.

**Nenhum achado.** When you found nothing, the comment (after the QA line, on a milestone PR) is a single line that names the commit and what you reviewed against, so the reader knows the review ran and on what basis:

> **Nenhum achado.** Li o commit `3f9a2c1` contra o corpo do PR e a issue #412.

> **Nenhum achado.** Li o commit `3f9a2c1` contra o PRD e os 17 cards da milestone `negociacao-assistida`.

No "LGTM", no summary of the change, no list of what you checked. A comment with no blocking finding approves the PR. Keep the whole comment under about 400 words, repro code aside: the cap trims notes, never a blocking finding.

**Write the comment itself in pt-BR**, in full sentences: the skill is English because it is how we build, but a PR comment is read by the team and belongs in the pt-BR column of `conventions`. Keep the domain vocabulary untranslated: "régua", "recusa", "bandeira" are the words the team uses. No arrow chains, no unexplained acronyms, no labels that only make sense to someone who read the whole diff: the person reading your comment did not follow your reasoning.
