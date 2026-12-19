---
name: queues-and-scheduling
description: revtriever-api BullMQ queues, message contracts, idempotent consumers, cron commands and fan-out. Use when publishing or consuming a message, creating a queue, command, sweep or retry, or deciding between inline and async work.
---

# Queues & scheduling — revtriever-api

BullMQ over Redis Cluster; queue names, message types, command keys and cron patterns are constants in `src/shared/constants/queues.constants.ts` and `commands.constants.ts`, and event contracts live in `src/shared/events/`, so producer and consumer cannot drift. ESLint rejects a `jobId` with `:` (BullMQ refuses it, and only at publish time). For effects that must never happen twice (the success-fee settlement) and for the webhook ingress read [external effects](references/external-effects.md).

## Async by default

- Work goes on a queue unless the caller needs the result to answer this request (validating a gateway credential on connect, issuing a session). Inline needs an argument: what breaks if it finishes two seconds later?
- Publish **facts of your own module** (`company.created`), never the consumer's work, so neither module knows the other.
- One queue per consumer purpose, never a giant queue with a type switch. Ordering is never assumed; per-aggregate order is a state-machine guard.

## Producing

- Publish through `QueuePublisherPort`. It builds the envelope (`requestId`, `companyId`, `occurredAt`, `trace`) from the context and defers the enqueue with `DatabaseClient.afterCommit`, so a publish inside a transaction leaves only if it commits.
- The payload carries ids and minimal facts, never entities or payer data: state may change before consumption and the consumer re-reads it.
- `afterCommit` prevents messages about rolled-back state but not the reverse: a crash between commit and enqueue loses the message. Every async flow needs a repair path (a re-request, a reconciliation tick, a script like `scripts/seed-default-flows.ts`); the first message whose loss means lost money or a double charge is the trigger for a transactional outbox.
- A `jobId` that still exists in Redis (kept completed or failed jobs) makes the next `add` a silent no-op; for work that legitimately repeats, put the period or version in the id or pass `replaceExisting: true`.

## Consuming

- A handler extends `QueueHandlerPort` and lives in `access/` (see architecture); the worker restores context before the first log line.
- **Idempotent, always**: delivery is at least once. Guard on state the handler can read, a conditional transition (`UPDATE ... WHERE status = 'expected'`, zero rows = already done) or a unique processed key, never on a flag the producer set or an ephemeral Redis key.
- Throw on a transient failure so it retries; for a permanent one (invalid payload, business impossibility) log at `error` and return, so a poison message does not cycle through every attempt. `@HandleJobFailure` routes the exhausted case to the handler's `handleJobFailure`.
- Contention on one aggregate uses `@JobMutex`, which yields with `moveToDelayed` without burning an attempt. Long work splits into smaller jobs: a handler that outlives its lock is picked up by a second worker.
- A job in the failed set is a bug report (`/admin/queues` lists them), not noise.

## Commands (the only cron)

- A `BaseCommand` declares key, queue, type and pattern; `CommandReconcilerService` upserts the schedulers at boot and removes any `-command` scheduler code no longer declares. Renaming a key skips one cycle.
- The scheduler replays one static template, so it cannot carry `requestId` or `trace`; the worker mints them per firing (`envelopeOf`). `payload` must be static too.
- Commands register in every environment, so the cron path runs long before production; `npm run tick -- <queue> [type]` fires one now.
- Per-item timing lives in data (an indexed timestamp swept by one command) or in a delayed job, never one scheduler per item. A tick is idempotent and cheap: a duplicate finds nothing to do, a missed one is healed by the next.
- Fan-out is one job per company or item, keeping the parent `requestId`; claims use `forUpdate().skipLocked()` (data-access).
- `@nestjs/schedule` is out: it fires once per instance, so two tasks double the work.
