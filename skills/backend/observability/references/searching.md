# Searching logs — revtriever-api

**Where.** The OTLP endpoint of each environment is the SSM parameter `/revtriever/observability/otlp-endpoint` (`infra/config/{dev,prod}.ts`); the task's stdout also lands in CloudWatch (`/revtriever/<env>/api` and `/engine`). Prod telemetry is on the shared self-hosted Grafana (behind Cloudflare Access; its URL is in the local Grafana credential file under `~/.secrets`, never in this repo), datasources `revtriever-loki`, `revtriever-tempo` and `revtriever-prometheus`; dev is on Grafana Cloud. Confirm the datasource before trusting an empty result: a lookup that found nothing proves nothing. Locally, the compose `lgtm` service is Grafana with Loki and Tempo.

The stream labels are `service_namespace`, `service_name`, `deployment_environment_name` and `level`; everything else (`requestId`, `companyId`, `identifier`, every `meta` key) is structured metadata filtered **after the pipe**. Putting one inside `{}` returns zero results without an error.

```logql
{service_name="revtriever-api"} | requestId="0199..."
{service_name="revtriever-api"} | flowId="0199..."
{service_name="revtriever-api"} | identifier="dunning-card-retry" | decision!="allowed"
sum by (reason) (count_over_time({service_name="revtriever-api"} | identifier="dunning-step" |= `dunning send blocked` [1h]))
```

- `message` travels as the log line, not as metadata: filter it with `|= "..."`; `| message="..."` silently matches nothing.
- `flowId` is on `dunning-engine`, `dunning-step` and `dunning-card-retry` alike, so one query reconstructs a case: which branch a switch took, why a send was blocked, whether a card retry was allowed.
- Use logs to find which execution and the `trace_id` on the line to jump to Tempo for where the time went. `requestId` survives batching and manual replays; `trace_id` is per execution.
- The raw gateway body is not in logs: it is in `GatewayEvents`, keyed by the event id the log carries.
