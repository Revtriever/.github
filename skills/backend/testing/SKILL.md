---
name: testing
description: revtriever-api test levels, Testcontainers harness, isolation and factories. Use when writing or changing a test, choosing unit vs integration, or touching test infrastructure.
---

# Testing — revtriever-api

Vitest at two levels: unit (`*.spec.ts` beside the code, `vitest.config.mts`) and integration (`test/integration/**/*.int-spec.ts`, `vitest.integration.config.mts`, real Postgres and Redis by Testcontainers). Pass explicit paths: `npm test -- <spec>`, `npm run test:int -- <spec>`.

## Choosing the level

- Logic gets a unit test; a query gets an integration test. Never mock Kysely internals: a test that wants to is an integration test, or the logic belongs outside the repository.
- Mock only at ports (repositories, mail, `QueuePublisherPort`, gateway ports). Test a module through its public application, never by mocking its private services.
- A change to Nest wiring (`*.module.ts`, a provider or a constructor) is only proven by booting: `test/integration/app-bootstrap.int-spec.ts` and `app-module-boot.int-spec.ts` for the API, `engine-app-boot.int-spec.ts` for the engine.
- Assert concrete expected values, never a formula recomputed in the test.

## The harness

- One Postgres container per run on tmpfs; migrations run once into `revtriever_template` (`test/integration/global-setup.ts`) and each database is a copy of it.
- Isolation is a rolled-back transaction (`inRollback` in `test/integration/support/test-database.ts`). A test that needs committed data (two connections, `forUpdate().skipLocked()`, `afterCommit`) uses `createIsolatedDatabase` (`support/isolated-database.ts`) instead and drops it.
- Every integration test creates its own company (`test/integration/support/factories.ts`) and runs inside its tenant context, which exercises tenant scoping for free. No shared seed data between tests.
- No `sleep()`: wait for a condition with a timeout, or the design is wrong.

## Coverage

There is no coverage gate: CI reports `test:cov` and `test:int:cov` to Sonar. Review coverage on the diff; one state-transition test beats ten getter tests.
