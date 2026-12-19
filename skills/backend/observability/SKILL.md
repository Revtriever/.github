---
name: observability
description: revtriever-api logs, requestId correlation, traces, metrics and alerts, and how to search them in an incident. Use when writing a log line, adding an entry point (endpoint, command, consumer), instrumenting a span or metric, creating an alert, or investigating through logs.
---

# Observability — revtriever-api

Logs are pino JSON through `LogService` (`src/core/observability/`); traces, metrics and log records leave by OTLP from `src/tracing.ts`. Nothing here is lint-enforced. To search logs in an incident read [searching](references/searching.md).

## Correlation

- Every flow entry point (HTTP middleware, cron tick, consumer of an external event) creates the `requestId` (uuid v7); everything downstream propagates it through `AppContext` and the queue envelope, never recreates it. A fan-out child keeps the parent `requestId` and adds its own id (`chargeId`, `jobId`).
- The acceptance test: filtering one `requestId` returns the whole story, entry point → queue hops → outbound calls. Code never passes or logs `requestId` by hand; the logger reads it from context.

## Log lines

- Call shape, usually inside the module's `*-log.service.ts`: `this.logService.info({ message, identifier: LOG_IDENTIFIER, meta })`. Each component declares one kebab-case `LOG_IDENTIFIER` (`<feature>-<operation>`); renaming it breaks saved queries and alerts, so treat it like a public API. The `*-log.service.ts` files declare them (`grep -rn "identifier" src --include=*-log.service.ts`).
- `message` is static text and data goes in `meta`: a static message is a reliable filter. Name messages so none is a prefix of another, since the search is a substring match.
- `meta` holds ids, counts, enums and durations, never whole entities, raw gateway payloads or buffers (log the id; the raw event is in `GatewayEvents`). Log the error `code`, not the translated text.
- **No payer personal data** (name, e-mail, phone, document, card data, Pix key, message content) in logs, spans or metrics, and no credential: a connection's webhook URL ends in the token that authorizes it (`url-redaction.ts` masks request URLs; anything you log yourself is on you).
- Levels: `error` = flow broken, a human may act, with the ids to replay; `warn` = degraded but self-healing; `info` = one line per meaningful state transition; `debug` = the rest, off in production. Healthy `/health` probes are silent in the access log (`access-log.ts`).

## Traces and metrics

- `src/tracing.ts` is the first import of `main.ts` and `main-engine.ts`: instrumentation patches modules at load, so importing the app first silently disables it. Auto-instrumentation covers HTTP, Postgres, AWS SDK and pino (`trace_id` in each line).
- Write a manual span only when its name is a business concept (`TracingService.withSpan('<context>.<business_action>', ...)`), never one per controller; attributes carry `companyId`, `requestId` and domain ids, same PII rule as logs.
- The queue carries the W3C carrier in the envelope and the worker resumes it (`continueFrom`), so publish → consume is one trace.
- Metric labels are closed sets (`outcome`, `result`, `reason`, `provider`, `stage`); `companyId` or any entity id is never a label, because each value is a new series. Slice by tenant in logs and traces.

## Alerts

- The failure mode of this product is silence: a stalled ruler throws nothing, it just stops recovering money. Any periodic producer needs a "did not run in the last N" rule with `NoData` mapped to `Alerting` (the default resolves it to OK).
- Alert on the age of the oldest waiting job, not on queue depth. An alert without a contact point is not done, and a rule provisioned before its telemetry flows is permanent noise.
