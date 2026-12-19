# Forms — revtriever-fe

React Hook Form + `@hookform/resolvers/zod` + zod 3. The schema in `features/<x>/schemas/<name>.schema.ts` is the single source of shape and messages, written in pt-BR because the user reads them.

- **Mirror the API, do not invent rules:** `passwordStepSchema` (`src/features/onboarding/schemas/signup.schema.ts`) states the API's password policy so the user sees it before submitting; the API stays the authority.
- **`useForm` with `mode: 'onTouched'`** (quiet until blur) and `defaultValues` for every field, `''` rather than `undefined`, annotated as `UseFormReturn<Input>`.
- **Fields:** `Field` (`src/shared/ui/field.tsx`) binds label, `aria-invalid`, `aria-describedby`, the error with `role="alert"` and the password toggle; spread `form.register('name')` and pass the error message. Reuse `OtpInput`, `DateField`, `SelectMenu`, `TokenField` before writing an input.
- **Server errors are form-level:** keep the `ApiError` and render `<FailureAlert error title />` above the submit (`src/features/auth/pages/login-page.tsx`). `error.fieldIssues()` gives `{ path, message }[]` for `form.setError` when a rule belongs to one input; no form maps them yet, so whoever introduces it sets the pattern.
- **Submit:** `<form noValidate>` so zod owns validation, `form.handleSubmit(async (input) => ...)` with `mutateAsync` in try/catch, and `Button` with `loading`/`disabled` plus a label that says what is happening.
- **A reusable form does not navigate:** the page owns what happens next.
- **Form shape vs API shape:** conversions live in `schemas/<name>.mapper.ts` as pure functions with their own spec (`billingProfilePayload` turns `''` into `null` and groups fields; `expiryPartsOf` splits `MM/AA`). The body type comes from the generated API types, the form type from `z.infer`. Split field groups into components that take the form (`src/features/billing/components/address-fields.tsx`).
- **Masks are cosmetic:** helpers in `src/shared/lib/format/input-masks.ts`; the schema validates the digits (the card schema strips non-digits and runs Luhn).
- **Sensitive fields:** the right `autoComplete` (`current-password`, `new-password`, `username`, `one-time-code`, `cc-number`, `cc-exp`, `cc-csc`) and `inputMode="numeric"` for codes and cards. Never log form values, put them in query params or keep them in `localStorage`; analytics carry only whitelisted properties.
