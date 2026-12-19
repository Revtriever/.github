---
name: api-conventions
description: revtriever-api zod DTOs, OpenAPI decorators, thin controllers and the problem+json error contract with its pt-BR message catalog. Use when creating or changing an endpoint, DTO, queue or webhook payload schema, or an error.
---

# API conventions — revtriever-api

Language, typing and lint are in `conventions`. Nothing below is lint-enforced: the review is the gate.

## Validation

- One library: **zod**, parsed at every boundary (HTTP via `nestjs-zod`, queue payloads, gateway webhooks). The inferred type is the DTO; after the boundary data is typed and never re-checked.
- Schemas live in the module's `validation/`, request and response side by side; a paginated response composes `pageSchemaOf(itemSchema)` from `src/shared/pagination/pagination.schemas.ts`.

## OpenAPI is the frontend's type source

revtriever-fe generates its client types from this document, so a missing `.describe()` or a wrong response schema becomes a wrong type in the client, not a docs gap.

- Every field carries `.describe()`; the decorators in `src/core/http/` render zod into OpenAPI through `zodToOpenAPI`.
- Every controller has `@ApiTags`; every endpoint has `@ApiOperation({ summary, description })` saying what happens, `@ApiZodBody`/`@ApiZodQuery` for input, `@ApiZodResponse` per status, and `@ApiProblemResponse` for each `RevError` it can throw (realistic `example`), plus the 400 of zod validation.

## Thin controllers

A controller receives, delegates and serializes. Shape conversion beyond that (assembling a DTO from several sources, formatting) is a mapper in `services/`, so queue consumers and scripts reuse it. Controllers never `try/catch` business errors: `src/core/http/rev-error.filter.ts` maps them.

## Error contract

- A `RevError` carries `code`, `status`, `meta` and `cause`, never text. Each module owns `domain/<feature>.messages.ts` (code → pt-BR text, `{placeholders}` filled from `meta`) and registers it with `ErrorMessageRegistry` in its application module's constructor; a code without a translation falls back to a generic message and logs `warn`.
- The response is problem+json `{ type, title, status, detail, requestId }`: `type` is the code, `detail` the translated message. `requestId` is what support asks the customer for. Logs and internal flow use the code, so queries stay language-independent.
- Translation lives in the exception filter, not an interceptor: interceptors miss what guards and pipes throw (401 from the auth guard, 400 from zod).
- Stack traces, SQL and raw gateway errors go to logs, never into `meta` or the response.
- An expected business outcome ("charge already paid") is a returned result, not an exception; throw only for a violated expectation.
