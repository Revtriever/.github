---
name: data-access
description: revtriever-api Kysely repositories, tenant scoping, soft delete, transactions and migrations. Use when creating a table, migration, repository or query, or handling a transaction.
---

# Data access — revtriever-api

Postgres + Kysely, no ORM. ESLint enforces the import side: the generated `DB` types are imported only by `domain/<feature>.types.ts` (and `src/core/database/`), raw `updateTable`/`deleteFrom` are banned in `*.repository.ts`, and only a domain injects a repository. Before writing or changing a migration read [migrations](references/migrations.md).

## Repositories

- Pick the base by table kind (`src/core/database/repositories/`): `TenantRepository` for a table with `companyId` and `deletedAt`, `GlobalRepository` otherwise. The tenant base reads `companyId` from `AppContext` and **throws** without it, so a missing context fails loud instead of reading across tenants.
- Scope is applied by the base helpers (`findOne`, `findById`, `findMany`, `findAllPaginated`, `createRow`, `updateRow`, `updateManyRows`, `softDeleteRow`). A query you build yourself on `this.db` (an insert with `onConflict`, a `forUpdate().skipLocked()` claim) gets no filter: stamp `companyId: this.companyId`, apply `this.scoped(where)` yourself, and test it against another company's rows and soft-deleted rows.
- `findMany` defaults to `limit 100`, and so does `findManySkipConstraint`: pass an explicit limit or page when the set can grow, or rows vanish silently.
- Cross-tenant reads (sweeps, pre-auth lookups by token) use `findManySkipConstraint`/`findOneSkipConstraint`. The method's name says it crosses tenants (`listActiveAcrossTenants`, `listIssuedSkipConstraint`) and a JSDoc `/** skipConstraint: <why> */` above it gives the reason, the one comment form `local/no-comments` lets through. A cross-tenant method named like a scoped one is how a leak hides in review.
- Methods speak the domain (`findResumable`, `markIssuedOnce`), not SQL. Inputs of create/update methods are `Pick<Insertable<T>, ...>` from the module's types file, not parallel DTO types.
- `findAllPaginated` applies `searchFields` and `orderBy.property` as dynamic column refs: they come from an allow-list constant in the application, never straight from the request.
- Reach for raw `sql` only for what the builder lacks; compile the builder version and read the emitted SQL first, since a single-connection test cannot tell a missing `SKIP LOCKED` apart. Say why in the PR.

## Soft delete

- `softDeleteRow` sets `deletedAt`, and every scoped read excludes deleted rows; there is no helper to read them back, so a flow that needs them writes its own query and says why.
- Uniqueness among live rows is a partial unique index (`WHERE "deletedAt" IS NULL`) matched by the `onConflict` target of the insert; a plain unique index blocks re-creation forever.

## Transactions

- Use `@UsingTransaction()` on the application method (nested calls join it) or `DatabaseClient.withTransaction(fn)` for the dynamic case; feature code never passes `trx` by hand.
- Transactions wrap a state transition, not a flow: never hold one across a gateway HTTP call. Queue publishes are deferred to after commit by the publisher (queues-and-scheduling).
- Concurrent claims use `forUpdate().skipLocked()` so workers take disjoint rows; prove it with two connections, not one.
