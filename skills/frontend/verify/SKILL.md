---
name: verify
description: Run revtriever-fe checks and gather browser evidence before opening or merging a PR.
---

# Verify — revtriever-fe

Run this once the implementation settles. CI runs only on push to `main` (`.github/workflows/ci.yml`), so a PR is proven on the machine that opens it, and the PR says what ran and what did not.

1. **Mechanical checks:** `node .claude/skills/verify/scripts/verify.mjs` (hand edits to `.claude/skills/`, a `src/routeTree.gen.ts` that disagrees with the route files, a `.test` file vitest never collects). It ends with what it did not check; carry that into the PR.
2. **Touched files and their specs:**
   - `npx eslint <files>` and `npx prettier --check <files>`;
   - `npm test -- <specs>` for the specs beside what changed, plus the route specs in `src/routes/-specs/` when a route or guard changed;
   - `npm run typecheck`;
   - `npm run build` when routes changed: on the default target it regenerates `src/routeTree.gen.ts` with every route, and that file goes in the same commit.
3. **Admin and tenant:** a change that touches admin routes or `VITE_APP_TARGET` also builds with `VITE_APP_TARGET=tenant` and `VITE_APP_TARGET=admin`, the targets the deploy workflows use; restore the route tree those builds rewrite before committing.
4. **API contract:** when the change consumes a new or changed endpoint, regenerate `src/shared/lib/api/schema.d.ts` with `npm run api:types` against the matching `revtriever-api` branch running locally, and make the screen degrade when a new optional field is absent before the API deploys.
5. **No whole run before the PR:** do not run `npm run ci:local` or the whole suite; several branches validating at once saturate the machine, and the CI on `main` is the full verification. A break that reaches `main` is fixed forward.
6. **Real browser proof, proportional to what could break:** `npm run dev` (or `npm run dev:admin`) against a local `revtriever-api`, whose compose includes Mailpit for e-mailed codes. Exercise the changed flow with its loading, empty and error states, in light and dark, and with the permissions it depends on. A screenshot does not prove an interaction: click through it. Report what you could not exercise as not verified.
