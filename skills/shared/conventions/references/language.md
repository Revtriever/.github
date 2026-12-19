# Language

The split is by audience, not by file type: how we build it is English; what it does and why we chose it is pt-BR.

| English                                         | pt-BR                                                 |
| ----------------------------------------------- | ----------------------------------------------------- |
| Code: identifiers, types, file names            | Business rules (`docs/regras/` in `revtriever-api`)   |
| Routes and URLs (`/flow`, `/email-templates`)   | Interface labels (menu, títulos, botões)              |
| Log messages and `LOG_IDENTIFIER`               | Product decisions (`docs/dunning.md`)                 |
| Error codes (`identity.invalid_email_otp`)      | Error messages: the pt-BR catalogue per module (`identity.messages.ts`) |
| Skills and design docs (`docs/identity.md`)     | Commits, issues, PR descriptions, PR comments         |
|                                                 | Anything a customer or a payer could read             |

- **A design doc and a business-rules doc about the same module are not duplicates.** One says the refresh token is opaque and rotates per family; the other says the session lasts 30 days and drops if someone reuses a credential. Different readers, different languages, both needed.
- **In prose the domain word stays pt-BR** ("régua", "bandeira", "recusa": the words the team uses, in a BR-specific domain of Pix, LGPD and limites de bandeira); **in code it is the same English every time**: the route is `/flow`, the menu says "Régua". A term missing below has not been decided: add the row in the PR that introduces it, so the next person does not invent a synonym.

| pt-BR (fala, docs, interface) | English (code, route, identifier) |
| ----------------------------- | --------------------------------- |
| régua                         | flow                              |
| cobrança                      | charge                            |
| recusa                        | decline                           |
| bandeira                      | card brand                        |
| modelo de mensagem            | template                          |
| MRR em risco                  | risk                              |
| co-piloto                     | copilot                           |
| campanha                      | campaign                          |
| achado                        | insight                           |
