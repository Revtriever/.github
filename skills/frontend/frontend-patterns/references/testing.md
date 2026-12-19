# Testing — revtriever-fe

Vitest + Testing Library + MSW in jsdom. `vitest.config.ts` and `test/setup.ts` are the source for the environment, the coverage gate and what runs; read them instead of a copy.

- **Only `*.spec.ts(x)` runs:** the config includes `src/**/*.spec.{ts,tsx}`, so a `.test.tsx` passes silently by never running. Specs sit beside the file; route specs go in `src/routes/-specs/`. Helpers in `test/` are imported by relative path, since `@/` maps only to `src`.
- **Coverage is a gate on the whole project:** new code ships with its spec, not with an exclusion.
- **Levels:** pure logic (formatters, masks, schemas, mappers, key factories, toast copy) gets plain unit specs; hooks run with `renderHook` or a small harness under `renderWithProviders`; screens run with RTL + MSW; guards, redirects and search params run through the real tree with `renderRouterAt(path)` (`test/router.tsx`), asserting `router.state.location`. There is no E2E suite.
- **Real providers:** `renderWithProviders` (`test/render.tsx`) wraps theme, a fresh `QueryClient` with `retry: false`, session, toast, page header and copilot focus. A page that only needs router hooks mocks `@tanstack/react-router` with `vi.hoisted` (`src/features/auth/pages/login-page.spec.tsx`).
- **Mock at the network seam:** `server.use(http.get('*/billing/plan', ...))`, never by stubbing data hooks, returning the real problem+json shape and status so `ApiError` and `FailureAlert` run for real. Unhandled requests fail the test: add a handler, and put it in `test/msw/handlers.ts` only when most specs need it.
- **Query by role and label:** when something is hard to query, fix the accessibility; `data-testid` is a last resort for non-semantic wrappers, never on something interactive.
- **Behaviour, not implementation:** a screen has at least the happy path, the empty state, an API error (message visible, `requestId` only on 5xx) and, with a form, one validation failure and one submit failure. Test titles are pt-BR sentences about behaviour.
- **Async:** `await screen.findBy...`; `userEvent.setup()` awaited; `vi.useFakeTimers()` deliberately and restored, never arbitrary timeouts.
- **Money in assertions:** build the text with `formatMoney(cents)` and normalize the NBSP (`.replace(/\u00A0/g, ' ')`) instead of hand-writing `R$ 450,00`.
- Leave out tests of `schema.d.ts`, `routeTree.gen.ts`, Tailwind classes, Radix internals or what a library documents.
