---
name: verify
description: Prove a revtriever-api change before opening or updating a PR — mechanical checks, lint, typecheck, targeted specs and a real-seam check proportional to risk.
---

# Verify — revtriever-api

Run this once the implementation settles. CI (`ci.yml`) runs only on push to `main`, so what you do not run here nobody runs before the merge; say in the PR what ran and what did not. Do not run `npm run ci:local` or a whole suite before a PR: several branches validating at once saturate the machine, and the CI on `main` is the full verification.

1. **Mechanical checks:** `node .claude/skills/verify/scripts/verify.mjs`. It fails on an edited applied migration, a hand edit under `.claude/skills/`, and a new migration that changes a table, column or enum type without regenerated `src/core/database/generated/database.types.ts`, then prints `not checked here:` for what it leaves to you. `--base <commit>` compares against something other than `origin/main`.
2. **Static checks on what you touched:** `npx eslint <files>`, `npx prettier --check <files>`, `npm run typecheck` (it builds `packages/*` first).
3. **Targeted tests:** `npm test -- <specs>` for the unit specs of the change; `npm run test:int -- <int-specs>` when a query, a repository, a transaction or a queue flow changed. A changed `*.module.ts`, provider, constructor or `main*.ts` also runs `test/integration/app-bootstrap.int-spec.ts`, `app-module-boot.int-spec.ts` and `engine-app-boot.int-spec.ts`, since an injection failure only shows at boot.
4. **When the change reaches them:**
   - `migrations/`: `npm run check:migrations`, then `npm run migrate:latest && npm run codegen` on the compose Postgres, committing the regenerated types.
   - A prompt, a model or `src/core/llm/`: compare representative cases before and after on the real model (`docs/llm.md`), healthy ones included; there is no eval harness here, so say what you ran.
   - `infra/` or `.github/workflows/`: `npx cdk diff` with the repository variables exported (infrastructure); nothing local proves a workflow.
5. **Real seam, proportional to risk:**
   - Bug fix: a test red on the current code and green with the fix, at the seam where the bug lives.
   - HTTP: call the route on the local stack (`npm run start:dev`) with a real DTO, including the problem+json error.
   - Queue or cron: run the flow (`npm run tick -- <queue>`, the `seed:*`/`fire:*`/`e2e:*` scripts) and redeliver once to see the idempotency hold.
   - Gateway or WhatsApp: a sandbox account (`npm run probe:gateway`, `npm run probe:whatsapp`), never a real payer.
   Report what you did not exercise under "Não verificado".
