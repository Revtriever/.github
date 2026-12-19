---
name: ui-and-styling
description: Build or review revtriever-fe screens and components, tokens, dark mode, loading, empty and error states, toasts, confirmations and money or date formatting.
---

# UI & styling — revtriever-fe

jsx-a11y recommended rules and function size are enforced by `eslint.config.mjs`. Colours, copy and the rest below are not, so they rest on you and the review.

## Visual

- **Semantic tokens first:** components use the tokens declared in `@theme` of `src/index.css` (`bg-surface`, `text-content-muted`, `border-border`, `text-positive` for money and success, `text-caution`, `text-critical`, `rounded-card`, `shadow-card`). The palette scales (`brand-*`, `money-*`, `warn-*`, `danger-*`) sit behind them and serve tinted surfaces only.
- **No raw hex, rgb or Tailwind default colours in a component:** nothing lints this here, so review is the gate. A new colour enters `src/index.css` as a token with a stated purpose.
- **Dark mode is a token flip:** `.dark` on `<html>` (set by `ThemeProvider`) overrides the semantic variables, so semantic classes need no `dark:` variant; `dark:` is for tinted surfaces (`bg-accent/10`, as in `src/shared/ui/alert.tsx`). Never a second set of components. Check both themes.
- **Shared classes:** `.surface-card` for a card surface, `.numeric` (tabular figures) on amounts, dates and counts, `font-mono` for ids and codes. Animations respect `prefers-reduced-motion`.

## Components

- **Reuse `src/shared/ui` first** (list the folder): `Button`, `Field`, `Modal`, `ConfirmDialog`, `Alert`, `FailureAlert`, `EmptyState`, `Money`, `Skeleton*`, `Loading`, `Pager`, `TabNav`, `SelectMenu`, `Tooltip` and others, built on Radix where behaviour is hard. They are domain-blind: a component that knows what a charge or a gateway is belongs to its feature.
- **Variants** come from `cva`, with the props type written by hand and the `cva(...)` result annotated (`src/shared/ui/button.tsx`); merge caller classes with `cn()`. Props are a `readonly` interface that spreads the native element props when the primitive wraps one.
- **Four states on every list, table and detail screen:** loading (a skeleton of the real layout inside `Loading label="..."`, which sets `role="status"` and `aria-busy`), empty (`EmptyState` with the action that fills it), error (`FailureAlert`, with retry where it helps) and content. A screen without an empty state is unfinished.
- **Accessibility the lint does not see:** icon-only buttons get an `aria-label`, icons are `aria-hidden`, interactive elements are real `button`/`a`, and focus rings come from the global `:focus-visible` style.

## Feedback and copy

- **Toasts:** `useToast()` from `src/app/providers/toast-provider.tsx` with a `ToastRequest` (`tone` from `TOAST_TONES`, `title`, `detail`), built by pure functions in `<feature>-toasts.ts`, past tense, saying what happened. API failures show the problem+json `detail`, not a generic text.
- **Destructive or irreversible actions** go through `ConfirmDialog` (`destructive`, `pending`) whose description names the consequence, never "Tem certeza?".
- **Progress:** anything slower than about 400 ms shows it (`Button loading`, skeleton), never a spinner standing in for the layout.
- **Copy** is pt-BR, inline or in the feature's `content/` (`src/features/billing/content/checkout-copy.ts`); identifiers and routes stay English, with the vocabulary of the `conventions` skill.

## Money and dates

- **Money:** `<Money cents />` (`src/shared/ui/money.tsx`) or `formatMoney(cents)` (`src/shared/lib/format/money.ts`), BRL over integer cents; `tone="positive"` for recovered revenue. Never `toFixed` or a hand-built `R$`.
- **Dates:** the API speaks UTC instants and the screen speaks Brasília time, through `src/shared/lib/format/brazil-time.ts` (`describeDayAndTime`, `toLocalInput`, `fromLocalInput`, `brazilDayAgo`) and `DateField`/`PeriodRangePicker`.
