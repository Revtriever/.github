# Typing beyond lint

The `typedef` block is the same in both `eslint.config.mjs`; only the exemption paths differ.

- **No barrel files** (`index.ts` that only re-exports): import from the concrete file, since barrels breed circular imports. No default export in either repo; only the API lints it.
- **File names are kebab-case with the framework suffix**: `billing-plan.application.ts`, `dunning-charges.repository.ts`, `use-settlements.query.ts`, `settlement-card.tsx`.
- **A function past the size limit is split** (subcomponents and hooks in the web app, smaller functions in the API), never granted more room or a disable comment.
- **A type guard instead of an `as` cast**, and `unknown` plus narrowing instead of `any`.

## The typedef exemption

`typedef.variableDeclaration` is off for the files listed in each `eslint.config.mjs`, for one reason: **the declaration is the source of a derived type, and annotating it destroys the derivation** (a zod schema behind `z.infer`, an `as const` map behind its union, a config object, a query-key factory read as a `readonly` tuple, a TanStack route, `createRouter(...)` in `main.tsx`, whose `Register { router: typeof router }` gives path typing to the whole app). A file that fails that test is annotated; widen the list only with that reason.

- **A hook's call site is annotated**: `const settlements: UseQueryResult<SettlementList> = useSettlements(1)`. The hook already declares the type, so repeating it costs one line and keeps the rule uniform.
- **`cva()` is not exempt**: hand-write the variant props type and annotate (`const buttonVariants: (props?: ButtonVariantProps) => string = cva(...)`); `VariantProps<typeof buttonVariants>` still resolves.
- **Annotate with the named type**, never a machine-generated structural blob: `UseFormReturn<TotpCodeInput>`, not `UseFormReturn<{ code: string }, any, ...>`. An annotation with `any` is worse than none.

## Flat config replaces, it does not merge

A later block that names a rule **replaces** that rule's configuration for the matching files; options do not merge. Two `no-restricted-imports` blocks over overlapping globs leave only the last one firing, and the first one's patterns stop in silence. Put the narrowest block last and absorb the broader patterns into it.
