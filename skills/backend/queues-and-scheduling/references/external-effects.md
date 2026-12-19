# External effects and webhook ingress — revtriever-api

## Charging money: the settlement flow

The success fee is where a duplicate is a customer charged twice, so it is defended in four layers, each because the one above can fail (`src/modules/billing/`):

1. **Deterministic `jobId`**: the floor trigger is `settlement-floor-<entryId>`, the charge day `settlement-charge-day-<companyId>-<day>`. A retried tick or a redelivered ledger job enqueues nothing new. Never key the floor trigger by day: a legitimate second settlement in the same month would be swallowed.
2. **`@JobMutex` by company** on `settlement-requested.handler.ts`: floor and charge day can fire for the same company at once; the loser yields with `moveToDelayed` and keeps its attempt.
3. **`BillingSettlements_single_open`**, unique on `companyId` where `status = 'pending'`: the layer that holds when Redis is gone. `open()` inserts with `onConflict doNothing`, so the loser gets `null`, not an exception.
4. **Idempotent emission by settlement id**: any `FeeChargePort` driver returns the same charge for the same settlement instead of creating a second one, for the process that dies between issuing and recording.

Gathering and issuing cannot share a transaction (issuing calls the provider, and a transaction held across a network call exhausts the pool). So a crash after gathering leaves a `pending` settlement that the unique index would block forever: `settle()` looks for one with `findResumable()` first. `markIssuedOnce` and `markPaidOnce` are conditional transitions, so a late duplicate updates zero rows instead of overwriting the first.

Failures are rows, not only logs: `BillingSettlementFailures` records the stage (`gather`, `issue`, `record`) and gets `resolvedAt` when the settlement finally issues, which is what an alert can count. Stage `record` is the dangerous one: the charge exists at the provider and our side does not know it.

The same layering applies to any new effect that must happen once (a charge, a write into a customer's system, a message a person reads).

## Webhook ingress (the one SQS)

Internal queues are Redis; gateway webhooks enter by API Gateway → SQS → `src/core/webhook-ingress/`, because SQS keeps the event when the app is down.

- The bridge knows no business rules: `WebhookIngressRouter` hands the raw message to the `WebhookIngressPort` whose `supports(provider)` matches (`src/modules/gateways/access/webhook-ingress.handler.ts`).
- **Persist before acking.** The SQS message is deleted only after the port returns, so `WebhookIngestionApplication.receive()` writes the raw body to `GatewayEvents` and publishes only its id. Pushing the raw body through Redis would move durability into memory.
- `POST /webhooks/:provider/:token` (local only, `LocalOnlyWebhookGuard`) calls the same application, so local and production converge at the first hop.
