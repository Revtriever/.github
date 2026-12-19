# .github

Repositório de defaults da org **Revtriever**: templates de issue e PR, o README público do perfil,
o script do project board, o contrato de trabalho dos agentes, a pasta de trabalho da org com a sua
trava e as **skills do Claude Code** distribuídas para os outros repos.

```
.github/
├── ISSUE_TEMPLATE/       # PRD, feature, bug, tech debt + links de contato
├── pull_request_template.md
└── workflows/sync-skills.yml
contract/                 # contrato de trabalho e inject.sh
guard/                    # trava da pasta de trabalho (Claude Code, Codex, Antigravity)
profile/README.md         # página pública da org (github.com/Revtriever)
skills/                   # fonte de verdade das skills do Claude Code
test/                     # testes dos scripts e fixtures/ (configuração fictícia da org acme)
workspace/                # setup.sh, workspace.json, AGENTS.md da raiz e os radares in-flight e pr-watch
setup-project.sh          # cria o project board da org
```

## Skills — source of truth centralizado

A pasta `skills/` deste repositório é a **fonte única de verdade** para as skills do Claude Code.
Cada repo recebe só as skills relevantes pro seu contexto, no formato nativo
`.claude/skills/<nome>/SKILL.md`.

### Como funciona

1. Abra um PR aqui alterando arquivos em `skills/`
2. O PR precisa de **aprovação humana** — esse é o gate de qualidade
3. Depois do merge em `main`, a action **Sync Skills** dá push direto na `main` dos repos configurados
4. Nenhuma aprovação adicional nos repos destino: o gate já aconteceu aqui
5. O Claude Code descobre as skills sozinho em `.claude/skills/`

### Estrutura

```
skills/
├── sync-config.json                 # mapeamento repo → grupos
├── shared/                          # todos os repos recebem
│   ├── conventions/SKILL.md         # idioma, tipagem, lint, git
│   └── pr-review/SKILL.md           # como revisar um PR
└── backend/                         # repos NestJS
    ├── api-conventions/SKILL.md     # DTO/zod, OpenAPI, controller, contrato de erro
    ├── architecture/SKILL.md        # camadas, ports, injeção, cache
    ├── data-access/SKILL.md         # Kysely, tenant, migrations
    ├── infrastructure/SKILL.md
    ├── local-dev/SKILL.md
    ├── observability/SKILL.md       # pino, OTel, requestId
    ├── queues-and-scheduling/SKILL.md
    ├── testing/SKILL.md
    └── verify/                      # prova antes do PR + scripts/verify.mjs
```

### Mapeamento por grupo

| Grupo        | Skills recebidas     | Repos            |
| ------------ | -------------------- | ---------------- |
| **backend**  | `shared` + `backend` | revtriever-api   |
| **frontend** | `shared`             | revtriever-fe    |

O front recebe só as `shared` porque as de backend são específicas de NestJS/Kysely/BullMQ — jogar
regra de repository layer num repo React é ruído, não padrão. Quando existir skill própria de
frontend, cria a pasta `skills/frontend/` e adiciona em `folders` do grupo.

Pra adicionar repos ou grupos, edite `skills/sync-config.json`.

### `.claude/skills` no repo destino é um espelho

A sync **poda** qualquer skill que não esteja no conjunto canônico do grupo. Ou seja: editar uma
skill direto no repo destino não adianta — o próximo sync sobrescreve; e criar uma skill local
solta faz ela sumir.

Cada repo sincronizado ganha um `.claude/skills/.synced-from-org` listando o conjunto canônico e
os grupos de origem — se o arquivo está lá, o diretório é gerido por este repo.

Se um repo precisa mesmo de uma skill só dele, declare em `keep` no `sync-config.json`:

```json
"keep": { "revtriever-api": ["skill-so-daqui"] }
```

Aí a poda respeita, mas o conteúdo continua sendo responsabilidade do repo.

### Execução manual

A action aceita `workflow_dispatch` com `repos` (lista separada por vírgula, ou `all`) e `dry_run`.

### Setup necessário

A action precisa do secret **`GH_TOKEN`** neste repositório. O `GITHUB_TOKEN` padrão só
tem escopo do repo onde o workflow roda, então não consegue dar push no `revtriever-api` /
`revtriever-fe`.

Use um **fine-grained PAT** restrito aos dois repos, com `Contents: Read and write`. Nada além
disso.

Os repos destino também precisam aceitar push direto na `main` pelo bot — se houver ruleset
bloqueando, a sync falha com `push bloqueado` no log.

O push da sync na `main` de cada repo de código roda o CI dele e, depois, o `deploy prod`, com o
mesmo código: é esperado.

## Contrato de trabalho

`contract/CONTRACT.md` é o contrato de trabalho dos agentes: quem decide o quê, a cadeia
(pergunta, hotfix, melhoria pequena, épico), o que conta como pronto, as paradas e o relatório. A
sync o escreve no `AGENTS.md` de cada repo de código com `contract/inject.sh`, entre os marcadores
`<!-- contract:start` e `<!-- contract:end -->`, logo depois do primeiro título. Só onde o
`AGENTS.md` já existe e não é link: a sync não cria o arquivo. Para mudar o contrato, PR aqui.

As skills que o contrato nomeia ficam em `skills/shared/` e vão para todos os repos: `planning`,
`grilling`, `diagnosing-bugs`, `prod-check`, `retro`, `product-ux-framing`, `interaction-design`,
`prototype`, `to-questionnaire`, `wait-what`, `writing-for-agents`, além de `conventions`,
`pr-review` e `qa-run`. As que vieram de terceiros dizem a origem no início do texto; as licenças
estão em `skills/LICENSE-*`.

## Pasta de trabalho

Toda sessão de agente parte de uma pasta única da org: uma pasta comum (não é repositório git) com
um clone de cada repositório, este entre eles com o nome `org-github`. Para montar ou atualizar:

```bash
mkdir <pasta> && cd <pasta>
gh repo clone Revtriever/.github org-github
bash org-github/workspace/setup.sh
```

O `setup.sh` pode rodar quantas vezes quiser e só reescreve o que vem daqui:

- clona os repositórios de `workspace/workspace.json` que ainda não estão na pasta;
- escreve o `AGENTS.md` da raiz (o título é o `product`, depois `workspace/AGENTS.md` com o contrato
  injetado por `contract/inject.sh`) e o link `CLAUDE.md`; cria `AGENTS.local.md` a partir de
  `workspace/AGENTS.local.example.md` só quando ele não existe;
- cria os atalhos `.claude/skills/<nome>` e `.agents/skills/<nome>` para cada skill de `skills/shared/`;
- copia a configuração e os radares para `.agents/` (`workspace.json`, `repo-context.mjs`,
  `in-flight.mjs` e `pr-watch.mjs`);
- liga a trava (`guard/guard.mjs`) no Claude Code (`.claude/settings.json`), no Codex
  (`.codex/hooks.json`) e no Antigravity (`.agents/hooks.json`, chave `hookKey`), com o lembrete
  `guard/pr-watch-hint.mjs` depois de cada comando;
- põe o limite de um nível de subagentes no Claude Code (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`).

Não toca em `AGENTS.local.md`, em `.agents/local/`, nos clones nem nos outros hooks que já existirem.
Depois de mudar `contract/`, `workspace/`, `guard/` ou o conjunto de skills de `skills/shared/`, puxe
este repo e rode o `setup.sh` de novo.

Na pasta montada:

- `node .agents/repo-context.mjs <clone>` mostra as instruções do repositório sem repetir o contrato;
- `node .agents/in-flight.mjs [--repo <clone>]` lista worktrees, PRs abertos, milestones em voo e
  issues com `decisão` da org;
- `node .agents/pr-watch.mjs review|merge --repo <clone> --pr <n>` acompanha a revisão automática de
  um PR, ou o CI, o deploy e o `prod-check` depois do merge.

### A trava

`guard/guard.mjs` bloqueia só o irreversível: `git push` direto para `main`, force-push sem
`--force-with-lease`, wipes locais de worktree (`git reset --hard`, `git clean -f`, `git checkout -- .`)
e leitura direta de segredos (`.env`, `~/.secrets`). Pede confirmação antes de disparar um workflow
`*-prod` que não seja deploy, ou um dos `productionWorkflows`. O único arquivo de credencial que
pode ser carregado com `source` é o `grafanaEnvFile`.

### Configuração da org e arquivos portáveis

O que é próprio da org fica em `workspace/workspace.json`, que o `setup.sh` copia para
`.agents/workspace.json`; os scripts o leem ao rodar.

| Campo | Quem lê | O que é |
| --- | --- | --- |
| `org`, `product` | todos; `product` é o título do `AGENTS.md` | a org no GitHub e o nome do produto |
| `repos`, `repoAliases` | `setup.sh`, `in-flight`, `pr-watch` | os clones da pasta e o nome local de um repo com outro nome no GitHub (`org-github` → `.github`) |
| `codeChecks`, `prodWorkflows` | `pr-watch` | por repo, o check (`workflow` e `job`) que roda no PR e precisa estar verde, e os workflows de deploy que provam a publicação |
| `applyWorkflows` | `pr-watch` | repo que publica por um workflow de apply: o job e os passos que precisam passar |
| `metricsWaitRepos` | `pr-watch` | repos em que o `prod-check` espera as métricas da versão nova e roda de novo |
| `productionWorkflows` | trava | workflows que rodam sobre dado de produção; a trava pede confirmação, além da regra do sufixo `-prod` |
| `grafanaEnvFile` | trava | o único arquivo de credencial (`~/...`) que pode ser carregado com `source` (só o nome, nunca o valor) |
| `review` | `pr-watch` | `maxReads` (teto de leituras), `automatedRepos` (repos com revisão automática), `approver` (a quem escalar); `tierTag`, `alternateReviewer` e `independentMarker` ficam de fora aqui, e sem eles nenhum parecer é marcado por faixa nem cita revisor alternativo |
| `hookKey` | `setup.sh` | a chave da trava em `.agents/hooks.json` |

Nesta org: a CI de `revtriever-api` e `revtriever-fe` roda só no push em `main`, então eles não têm
`codeChecks`; o check de PR existe só em `revtriever-docs` (`verify`) e `revtriever-site` (`deploy`).
A revisão automática (`claude-review.yml`) roda nos PRs para `main` de `revtriever-api` e
`revtriever-fe`, com teto de duas leituras: a terceira é uma parada do contrato.

**Arquivos portáveis** são os mesmos em toda org que usa esta estrutura e chegam aqui sem mudança;
só `workspace/workspace.json`, `workspace/AGENTS.md`, `workspace/AGENTS.local.example.md`, este
README e o contrato são desta org:

- scripts: `workspace/setup.sh`, `workspace/in-flight.mjs`, `workspace/pr-watch.mjs`,
  `workspace/repo-context.mjs`, `guard/guard.mjs`, `guard/pr-watch-hint.mjs` e `contract/inject.sh`;
- testes: `guard/guard.test.mjs`, `guard/pr-watch-hint.test.mjs`, `workspace/setup.test.mjs`,
  `workspace/in-flight.test.mjs`, `workspace/pr-watch.test.mjs`, `workspace/pr-watch-herdr.test.mjs`
  e a configuração fictícia `test/fixtures/workspace.example.json` (org `acme`).

Um arquivo portável muda igual em todas as cópias dele; uma mudança só daqui some na próxima cópia.
Testes (nenhum workflow deste repo os roda; rode antes do PR):

```bash
node --test guard/*.test.mjs workspace/*.test.mjs test/*.test.mjs
```

## Workflows

| Workflow        | Trigger                                                   | O que faz                                                             |
| --------------- | --------------------------------------------------------- | --------------------------------------------------------------------- |
| **Sync Skills** | Push em `main` alterando `skills/` ou `contract/`, ou manual | Sincroniza `.claude/skills/` e o contrato no `AGENTS.md` dos repos do config |

A Sync Skills copia só `skills/` e o contrato: `workspace/`, `guard/` e `test/` não vão para os repos
de código e não a disparam.

## Issue templates

`.github/ISSUE_TEMPLATE/` — valem para todos os repos da org que não tenham template próprio.

| Template          | Título    | Labels aplicadas                      |
| ----------------- | --------- | ------------------------------------- |
| 📋 PRD (Roadmap)  | `[PRD] `  | `type: prd` · `status: refinement`     |
| ✨ Feature        | `[FEAT] ` | `type: feature` · `status: refinement` |
| 🐛 Bug            | `[BUG] `  | `type: bug` · `status: refinement`     |
| 🧱 Débito técnico | `[TECH] ` | `type: tech-debt` · `status: refinement` |

As labels são aplicadas pelos templates, mas **não são criadas por este repo** — precisam existir
na org/repo, senão o GitHub ignora silenciosamente. `config.yml` mantém issue em branco habilitada
e um link de contato para as skills do `revtriever-api`.

## PR template

`.github/pull_request_template.md` — o que muda, por quê, como validar e um checklist de merge
(lint/typecheck/testes, Swagger, migration aditiva, PII em log, skills atualizadas, custo AWS).

## Perfil público da org

`profile/README.md` é a página renderizada em [github.com/Revtriever](https://github.com/Revtriever).
Mudou repo ou posicionamento, atualiza lá.

## Project board

`setup-project.sh` cria o project board da org com os campos de gestão (Priority, Size, Work, Area,
Epic, Target, Spent) e vincula `revtriever-api` e `revtriever-fe`. Requer escopo `project` no `gh`:

```bash
gh auth refresh -h github.com -s project
./setup-project.sh
```

As colunas de Status ficam por conta da UI — sugestão no final do script.
