# Tables and migrations — revtriever-api

`npm run check:migrations` enforces the file name (`AAAAMMDDHHMMSS_kebab-case.ts`, unique prefix); the verify skill's script fails an edited applied migration and a schema change without regenerated types. The CI on `main` re-runs `migrate:latest` + `codegen` and fails on drift.

## Shape

- Tables PascalCase plural (`DunningCharges`, `GatewayEvents`), columns camelCase; `id` uuid v7, `createdAt`/`updatedAt` `timestamptz` default `now()`, nullable `deletedAt` on tenant tables.
- A tenant table has `companyId uuid NOT NULL` referencing `Companies` with `onDelete('cascade')` (or `set null` when the row must outlive the company), and its composite indexes lead with `companyId`.
- Money is `bigint` cents; raw gateway payloads are `jsonb`.
- Status columns are native Postgres enums (`CREATE TYPE`, grown with `ALTER TYPE ... ADD VALUE IF NOT EXISTS`). A value is never removed or renamed in place, and the new value is usable only after the migration that adds it commits; `npm run codegen` picks it up as a new union member.
- Check `src/core/database/generated/database.types.ts` before adding a table or column: the name may already exist.

## Changing a schema safely

- Never edit or delete an applied migration: Kysely records it by file name and will not re-run it; fix forward with a new one.
- Expand before contract: the new column arrives nullable or defaulted, code deploys, a backfill runs, the constraint tightens in a later migration. No single-step rewrite of a hot table.
- The deploy runs migrations before the new task takes traffic (`deploy-prod.yml`, step `migrate`), so the old version keeps writing against the new schema: both must tolerate it, and a rollback redeploys code only, never the schema.
- Workflow: `npm run migrate:make` → `npm run migrate:latest` → `npm run codegen` → commit the migration and the regenerated types together.
