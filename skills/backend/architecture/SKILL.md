---
name: architecture
description: revtriever-api module layout, layer modules, DI ports, per-module config, AppContext, workspace packages and caching. Use when creating a module, provider, command, package or cache, or wiring DI across modules.
---

# Architecture — revtriever-api

Who imports whom is enforced by `eslint.config.mjs`: `boundaries/dependencies` (shared → shared; core → core/shared; a module → its own files, `*.module.ts` or `services/**` of another), the per-folder `no-restricted-imports` blocks (`access → application → domain → repository`, only a domain injects a repository, `core/` included; an application never injects another application; a service never injects an application), `Scope.REQUEST` (`no-restricted-properties`) and the workspace-package rules (no Nest inside `packages/*`; `@revtriever/gateways` only through its entrypoint). The lint message names this skill; what follows is what it cannot see.

## When the lint blocks you

- Code another module needs becomes a **service in the owning module**, exported by its application module. An exception to the rule is almost never the answer: the rule exists because a reach-down creates a cycle the moment someone extracts the code.
- Type imports cross freely (`import type`): `domain/<feature>.types.ts` is data, not an injectable.

## Layer modules

Each feature is one Nest module per layer, chained by imports; `src/modules/identity/` is the reference.

- `app.module.ts` imports each feature's root `<Feature>Module`, which imports its access module. There are two applications: `src/main.ts` (`AppModule`) and `src/main-engine.ts` (`EngineAppModule`); a module the engine serves is wired into both.
- Entry points (controllers, `*.command.ts`, `*.handler.ts`/`*.handlers.ts`) live only in `access/`, never in a `jobs/` or `consumers/` folder beside the layers.
- **Register a command and the handler of its tick in the same module.** Split, it fails silently both ways: without the command, `CommandReconcilerService` removes the scheduler on the next boot; without the handler, `BullWorkerService` logs `handlerMissing` and drops the job.
- Outsiders import a layer module (`<Feature>DomainModule`, `<Feature>ApplicationModule`), never the root and never `<Feature>RepositoryModule`.
- A `core/` module that persists gets the same `domain/` + `repositories/` split; being infrastructure buys no exemption.

## Ports, config and context

- An **abstract class is the port** (contract and DI token) when there is, or will plausibly be, more than one implementation, or the dependency touches the outside world (payment gateways, message senders, mail, LLM, queue, clock). One conceivable implementation is ceremony.
- Each module declares its own config with `registerAs('<feature>', ...)` validated by zod at boot and injects it as `ConfigType<typeof dunningConfig>`; it never reads another module's namespace nor `ConfigService.get('...')` with a string key, so a missing env var fails at boot instead of at runtime.
- All per-flow state lives in `AppContext` (AsyncLocalStorage). Context is created only at entry points (HTTP middleware, auth guard via `enrich`, queue worker, tick); mid-flow code never creates it and never receives it as a parameter.
- Context is immutable: act as another tenant by re-entering, `context.run({ ...parent, companyId }, fn)` or `@AsCompany()` (runs as the tenant of its first parameter, so tenant-entering methods take `companyId` first). Mutating the stored object leaks across `Promise.all` siblings.

## Workspace packages

Gateway adapters and other framework-free code live in `packages/*` as npm workspaces (`ls packages`).

- A package throws its own error type; the app maps it to a `RevError` at the boundary, because the mapping is the app's decision.
- The app wires adapters in a Nest module and looks them up through a registry service; discovery and DI stay in `src/`.
- `packages/*/src/index.ts` is the package's public API and the only sanctioned barrel.
- `src/` reads the packages' `dist/`: the `npm` scripts build them first (`pretest`, `pretypecheck`, `prestart:dev`), a bare `npx vitest` does not, so run `npm run build:packages` after editing a package.

## Caching

There is no application cache today. When one is needed it enters as a port in `src/core/`, and these hold:

- **Cache is disposable.** If flushing it would break correctness (a duplicated send, another tenant's data, lost idempotency), the data belongs in Postgres.
- Every tenant-scoped key carries `companyId` (`<area>:<companyId>:<rest>`), because a cross-tenant hit is a data leak; key builders live next to the owning module.
- Never cache money: a stale amount is a wrong charge.
