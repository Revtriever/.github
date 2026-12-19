---
name: infrastructure
description: revtriever-api AWS CDK stacks, deploy workflows, secrets, health endpoints and cost limits. Use when touching infra/, .github/workflows/, environment config, SSM parameters or an AWS resource.
---

# Infrastructure — revtriever-api

Read `infra/config/{dev,prod}.ts`, `infra/bin/revtriever.ts` and `infra/lib/` before proposing a change; `README.md` says how the dev environment is switched on.

## Ownership and config

- The VPC, the RDS instance and the Valkey cluster in these stacks are shared: other products deploy into the same accounts and import them by id, and the dev database stays up on its own schedule because they use it. Replacing or reshaping one of them is a change for every product; confirm who imports it first.
- Infra changes go through CDK and a PR, never the console. Environment differences are data in `infra/config/`, not duplicated stacks.
- Account ids and personal data come from the environment (`fromEnvironment` in `infra/config/environment.ts`): `AWS_ACCOUNT_ID_DEV`/`AWS_ACCOUNT_ID_PROD` are required and the synth fails naming the missing one. To run `cdk synth`/`diff` locally, export the same repository variables first (`gh variable list -R Revtriever/revtriever-api`); under the test runners a placeholder is used. Never write an id into the code.

## Secrets

- Real secrets: SSM SecureString under `/revtriever/<name>`, injected by ECS at task start; a missing parameter fails the task start. Rotation = update the parameter + force a new deployment.
- Customer gateway credentials are data: encrypted in Postgres through `CryptoPort`, never in SSM, env or logs.
- AWS auth from GitHub is OIDC only, one deploy role per account; prod's role only trusts the `production` environment. A workflow asking for `AWS_ACCESS_KEY_ID` is wrong.

## Deploy and rollback

- `ci.yml` runs on push to `main`; `deploy-prod.yml` runs on the green `CI` (`workflow_run`), never on a push or tag, so prod cannot race a still-running CI. Dev deploys only by hand (`deploy-dev.yml`, `workflow_dispatch`).
- The deploy migrates before the new task takes traffic, so migrations are expand → deploy → contract (data-access). Rolling back redeploys an older commit's code; the schema only rolls forward.
- The task runs two containers from the same image, the API (`main.ts`) and the engine (`main-engine.ts`); a change to bootstrap, health or shutdown applies to both.
- `GET /health` is liveness and touches no dependency (a slow database must not get the task killed); `GET /health/ready` checks the database and answers 503 when degraded. `enableShutdownHooks()` drains requests and consumers on SIGTERM.

## Cost

- No NAT Gateway (`natGateways: 0`) and no ALB: ingress is the `cloudflared` sidecar tunnel. Both environments run on Fargate Spot; dev shuts down off-hours.
- Anything always-on that a PR adds states its monthly cost in the PR description.
