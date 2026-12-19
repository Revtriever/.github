# This machine and this person

Local to this workspace: it is not versioned and goes to no repo. Shared rules live in `AGENTS.md`. Keep only invariants of this machine or person that apply to almost every session, and delete a line when it stops being true. Put open tasks, measurements, and follow-ups in GitHub issues (never here), and conditional local playbooks in `.agents/local/<topic>.md` behind a one-line pointer.

## Who works here

- **<name>** works here (`<github-login>`). The contract says who decides what.

## Local playbooks (load on demand)

- <one-line pointer per conditional playbook in `.agents/local/<topic>.md`, or remove this section when you have none>

## This machine

- <limits: architecture, memory, CPU, concurrent sessions running here>
- <anything differing from the repo's setup docs; if temporary, include the condition that removes it>

## Credentials

- `~/.secrets/revtriever-grafana.env`: Grafana URL and read token, read by `prod-check` (`REVTRIEVER_GRAFANA_ENV` overrides). Keep secret values out of output, logs, and files.
