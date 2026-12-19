# Public repository

`revtriever-api` and `revtriever-fe` are private; `Revtriever/.github` is public, and the skills, the working contract and the templates it holds are synced into the code repos from there. A skill, the contract, an issue, a PR or a commit message in `Revtriever/.github` never carries an AWS account id, a VPC, subnet, security group or database identifier, an endpoint or hostname of our infrastructure, an ARN, a personal e-mail or phone, a customer's name, a token, a key or a password.

- Write the rule and where the value lives instead: a repository variable or secret (`gh variable list`), an SSM parameter by name, a local credential file outside every repo. Examples use placeholders (`<account-id>`, `example.com`).
- In the private code repos the same values still come from variables, secrets or SSM, never from the tree (`infrastructure`): a private repo is one leaked clone away from public.
- A value that leaked once is rotated, not only deleted in a later commit: it stays in the history.
