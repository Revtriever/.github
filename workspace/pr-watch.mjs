#!/usr/bin/env node
// Vigia assincrono de PR e pos-merge para Antigravity, Claude Code e Codex.
// Roda em background fora do LLM (0 tokens na espera) e devolve um veredito
// deterministico quando a revisao do Claude (ate o teto de leituras da org), os checks do PR ou o deploy
// na main (+ prod-check) terminarem. O que e proprio da org vem de workspace.json, ao lado deste arquivo.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CONFIG_FILE =
  process.env.AGENTS_WORKSPACE_CONFIG || path.join(path.dirname(fileURLToPath(import.meta.url)), 'workspace.json');

export function loadConfig(file = CONFIG_FILE) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const READ_ORDINAL_WORDS = ['primeira', 'segunda', 'terceira', 'quarta', 'quinta', 'sexta', 's[eé]tima', 'oitava', 'nona', 'd[eé]cima'];
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NEVER_RE = /(?!)/;

export let ORG = '';
export let REPO_ALIASES = {};
export let MAX_READS = 0;
export let INDEPENDENT_MARKER = '';
let CODE_CHECKS = new Map();
let PROD_WORKFLOWS = {};
let APPLY_WORKFLOWS = {};
let METRICS_WAIT_REPOS = new Set();
let AUTOMATED_REVIEW_REPOS = new Set();
let APPROVER = '';
let ALTERNATE_REVIEWER = '';
let CAP_VERDICT = '';
let TIER_VERDICT = '';
let TIER_LABEL = '';
let TIER3_TAG_RE = NEVER_RE;
let LEADING_TIER3_RE = NEVER_RE;
let PREAMBLE_LINE_RE = /^\*\*Rodada de QA:\*\*/i;
let REFUSAL_RE = NEVER_RE;

export function useConfig(config) {
  const review = config?.review ?? {};
  ORG = typeof config?.org === 'string' ? config.org : '';
  REPO_ALIASES = { ...(config?.repoAliases ?? {}) };
  CODE_CHECKS = new Map(Object.entries(config?.codeChecks ?? {}).map(([repo, check]) => [repo, [check.workflow, check.job]]));
  PROD_WORKFLOWS = { ...(config?.prodWorkflows ?? {}) };
  APPLY_WORKFLOWS = { ...(config?.applyWorkflows ?? {}) };
  METRICS_WAIT_REPOS = new Set(config?.metricsWaitRepos ?? []);
  AUTOMATED_REVIEW_REPOS = new Set((review.automatedRepos ?? []).map((repo) => `${ORG}/${repo}`));
  MAX_READS = Number.isInteger(review.maxReads) && review.maxReads > 0 ? review.maxReads : 1;
  INDEPENDENT_MARKER = typeof review.independentMarker === 'string' ? review.independentMarker : '';
  APPROVER = review.approver || 'mantenedor';
  ALTERNATE_REVIEWER = review.alternateReviewer || '';
  CAP_VERDICT = `TETO_${MAX_READS}_LEITURAS`;
  const refusal = READ_ORDINAL_WORDS[MAX_READS];
  REFUSAL_RE = refusal ? new RegExp(`^\\*\\*${refusal} leitura:\\s*n[aã]o li\\.?\\*\\*`, 'i') : NEVER_RE;
  const tier = typeof review.tierTag === 'string' && review.tierTag.trim() ? review.tierTag.trim() : null;
  if (!tier) {
    TIER_LABEL = '';
    TIER_VERDICT = '';
    TIER3_TAG_RE = NEVER_RE;
    LEADING_TIER3_RE = NEVER_RE;
    PREAMBLE_LINE_RE = /^\*\*Rodada de QA:\*\*/i;
    return;
  }
  const tag = escapeRegExp(tier).replace(/\s+/g, '\\s+');
  TIER_LABEL = tier;
  TIER_VERDICT = `${tier.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_SIGN_OFF`;
  TIER3_TAG_RE = new RegExp(`\\[${tag}[^\\]]*\\]`, 'i');
  LEADING_TIER3_RE = new RegExp(`^(?:\\*\\*)?\\[${tag}[^\\]]*\\](?:\\*\\*)?\\s*`, 'i');
  PREAMBLE_LINE_RE = new RegExp(`^(?:(?:\\*\\*)?\\[${tag}[^\\]]*\\](?:\\*\\*)?|\\*\\*Rodada de QA:\\*\\*)`, 'i');
}

useConfig(loadConfig());

const CLAUDE_AUTHORS = new Set(['claude', 'claude[bot]', 'app/claude']);
const CRASH_AUTHORS = new Set(['github-actions', 'github-actions[bot]', 'app/github-actions', ...CLAUDE_AUTHORS]);
const ACTIVE_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED']);
const SPOT_RERUN_WORKFLOWS = new Set(['rerun spot', 'rerun spot-killed jobs']);
const IGNORED_MERGE_WORKFLOWS = new Set(['claude review', 'sonar', ...SPOT_RERUN_WORKFLOWS]);
const IGNORED_MERGE_EVENTS = new Set(['issue_comment', 'schedule', 'pull_request', 'workflow_dispatch']);
const MERGE_RUN_FIELDS = 'databaseId,headSha,headBranch,workflowName,name,event,status,conclusion,attempt,createdAt,updatedAt,url';

const HELP_TEXT = `Uso:
  node .agents/pr-watch.mjs review --repo <repo> --pr <num> [opcoes]
  node .agents/pr-watch.mjs merge  --repo <repo> (--pr <num> | --sha <sha>) [--clone <dir>] [opcoes]

Vigia revisao automatica + checks do PR (modo review) ou CI + deploy + prod-check na main (modo merge).
Em org-github, SYNC_OK confirma contrato e skills nas branches principais dos destinos.
Rode em background e guarde a saida. O aviso nao autoriza outra leitura, merge ou acao em producao.

Opcoes comuns:
  --repo <nome|owner/repo>  Repositorio (nome do clone, nome no GitHub, .github ou org-github)
  --interval <seg>          Intervalo entre consultas (padrao: 25)
  --timeout <seg>           Tempo maximo de espera (padrao: 900 em review, 1800 em merge)
  --once                    Avalia o estado atual uma unica vez e sai sem esperar
  --notify                  Envia toast via \`herdr notification show\` ao concluir
  --wake-pane <pane>        Acorda a propria sessao ($HERDR_PANE_ID) se idle/done
  --json                    Saida estruturada em JSON
  -h, --help                Mostra esta ajuda

Opcoes do modo review:
  --pr <numero>             Numero do PR (obrigatorio)
  --since <iso>             Ignora comentarios anteriores a este timestamp ISO

Opcoes do modo merge:
  --pr <numero>             PR ja integrado em main (usa o SHA do merge)
  --sha <commit>            Alternativa a --pr: SHA especifico de main (7 a 40 caracteres)
  --clone <pasta>           Clone local para rodar prod-check.sh (padrao: detecta <workspace>/<repo>)
  --no-prod-check           Nao executa prod-check.sh ao final do deploy`;

export function normalizeRepo(raw) {
  if (!raw) return '';
  if (raw.includes('/')) {
    const [owner, name] = raw.split('/', 2);
    return `${owner}/${REPO_ALIASES[name] ?? name}`;
  }
  return `${ORG}/${REPO_ALIASES[raw] ?? raw}`;
}

export function localCloneName(fullRepo) {
  const name = fullRepo.includes('/') ? fullRepo.split('/')[1] : fullRepo;
  return Object.keys(REPO_ALIASES).find((clone) => REPO_ALIASES[clone] === name) ?? name;
}

export function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    return { help: true };
  }
  const mode = args[0];
  if (mode !== 'review' && mode !== 'merge') {
    throw new Error(`modo invalido "${mode}" (use "review" ou "merge")`);
  }
  const opts = {
    mode,
    repo: '',
    pr: null,
    sha: null,
    since: null,
    clone: null,
    intervalSec: 25,
    timeoutSec: mode === 'review' ? 900 : 1800,
    once: false,
    notify: Boolean(process.env.HERDR_PANE_ID),
    wakePane: null,
    noProdCheck: false,
    json: false,
  };
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    const [flag, inlineValue] = token.includes('=') ? [token.slice(0, token.indexOf('=')), token.slice(token.indexOf('=') + 1)] : [token, null];
    const next = () => (inlineValue !== null ? inlineValue : args[(i += 1)]);
    switch (flag) {
      case '--repo':
      case '-R':
        opts.repo = normalizeRepo(next());
        break;
      case '--pr':
        opts.pr = Number(next());
        break;
      case '--sha':
        opts.sha = next();
        break;
      case '--since':
        opts.since = next();
        break;
      case '--clone':
        opts.clone = next();
        break;
      case '--interval':
        opts.intervalSec = Math.max(5, Number(next()));
        break;
      case '--timeout':
        opts.timeoutSec = Math.max(10, Number(next()));
        break;
      case '--once':
        opts.once = true;
        break;
      case '--notify':
        opts.notify = true;
        break;
      case '--no-notify':
        opts.notify = false;
        break;
      case '--wake-pane':
        opts.wakePane = next();
        break;
      case '--no-prod-check':
        opts.noProdCheck = true;
        break;
      case '--json':
        opts.json = true;
        break;
      default:
        throw new Error(`opcao desconhecida: ${token}`);
    }
  }
  if (opts.repo && !/^[a-z0-9_-]+\/[a-z0-9_.-]+$/i.test(opts.repo)) throw new Error('repositorio invalido');
  if (!opts.repo) throw new Error('informe --repo <repositorio>');
  if (mode === 'review' && (!Number.isInteger(opts.pr) || opts.pr <= 0)) {
    throw new Error('informe --pr <numero> no modo review');
  }
  if (mode === 'merge') {
    const byPr = Number.isSafeInteger(opts.pr) && opts.pr > 0 && opts.sha === null;
    const bySha = opts.pr === null && /^[0-9a-f]{7,40}$/i.test(opts.sha);
    if (!byPr && !bySha) throw new Error('informe --pr <numero> ou --sha <commit> no modo merge');
  }
  if (opts.since !== null && !Number.isFinite(Date.parse(opts.since))) throw new Error('--since invalido');
  return opts;
}


// A declaration can consume one failed Actions run, never set the counter or clear a verdict.
export function reviewHistory({ repo, comments = [], author }) {
  let count = 0;
  let runId = null;
  let invalidDeclaration = false;
  const used = new Set();
  const reviewed = [];
  for (const comment of comments) {
    const event = parseReviewComment(comment);
    if (event || isClaudeTriggerComment(comment)) runId = null;
    if (event?.kind === 'crash' && !CLAUDE_AUTHORS.has(event.author) && AUTOMATED_REVIEW_REPOS.has(repo)) {
      const id = event.body.split(`https://github.com/${repo}/actions/runs/`)[1]?.match(/^\d+\b/)?.[0];
      if (id && !used.has(id)) runId = id;
    }
    if (event?.kind === 'seventh_read_refusal') count = Math.max(count, MAX_READS);
    if (event?.kind === 'review') {
      count = Math.max(count + 1, event.readNumber ?? 1);
      reviewed.push(event.reviewedSha);
    }
    if (!INDEPENDENT_MARKER || !author?.login || comment.author?.login !== author.login ||
      !comment.body?.startsWith(INDEPENDENT_MARKER)) continue;
    const record = parseIndependentReview(comment, author.login);
    if (runId && record?.runId === runId && record.round === count + 1) {
      count++;
      used.add(runId);
      reviewed.push(record.head);
    } else invalidDeclaration = true;
    runId = null;
  }
  return { count, runId, reviewed, invalidDeclaration };
}

const READ_ORDINALS = { segunda: 2, terceira: 3, quarta: 4, quinta: 5, sexta: 6 };
const ORDINAL_PATTERN = Object.keys(READ_ORDINALS).join('|');
const REVIEW_OPENER_RE = new RegExp(
  `^(?:\\*\\*Nenhum achado(?:\\s+que\\s+bloqueie|\\s+novo)?\\.?\\*\\*|Li o commit\\b|(?:\\*\\*)?(?:${ORDINAL_PATTERN})\\s+leitura\\.?(?:\\*\\*)?)`,
  'i',
);
const ORDINAL_RE = new RegExp(`(?:^|[\\s.*])(${ORDINAL_PATTERN})\\s+leitura\\b`, 'i');

export function stripTierPrefix(firstLine) {
  return String(firstLine ?? '').replace(LEADING_TIER3_RE, '').trim();
}

export function parseReviewComment(comment) {
  const author = String(comment?.author?.login ?? '').toLowerCase();
  const body = String(comment?.body ?? '').trim();
  if (!body || body.startsWith('<!--')) return null;
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = lines[0];
  const normalizedFirst = stripTierPrefix(firstLine);
  const createdAt = comment?.createdAt ?? null;
  const url = comment?.url ?? null;

  if (CRASH_AUTHORS.has(author) && /^\*\*Revis[aã]o do Claude n[aã]o publicada\.?\*\*/i.test(normalizedFirst)) {
    return { kind: 'crash', author, createdAt, url, firstLine, body };
  }
  if (!CLAUDE_AUTHORS.has(author)) return null;

  if (REFUSAL_RE.test(normalizedFirst)) {
    return { kind: 'seventh_read_refusal', author, createdAt, url, firstLine, body };
  }

  let headerIndex = -1;
  let headerLine = null;
  let normalizedHeader = '';
  for (let i = 0; i < Math.min(lines.length, 3); i += 1) {
    const candidate = stripTierPrefix(lines[i]);
    if (REVIEW_OPENER_RE.test(candidate)) {
      headerIndex = i;
      headerLine = lines[i];
      normalizedHeader = candidate;
      break;
    }
    if (!PREAMBLE_LINE_RE.test(lines[i])) break;
  }
  if (!headerLine) return null;

  const headerScope = lines.slice(0, headerIndex + 1);
  const tier3Tag = headerScope.map((line) => TIER3_TAG_RE.exec(line)?.[0]).find(Boolean) ?? null;
  const isTier3 = Boolean(tier3Tag);
  const displayFirstLine =
    headerIndex === 0
      ? firstLine
      : tier3Tag && !TIER3_TAG_RE.test(headerLine)
        ? `${tier3Tag} ${headerLine}`
        : headerLine;

  const openerPrefix = normalizedHeader.split(/\bLi o commit\b/i, 1)[0];
  const ordinalMatch = ORDINAL_RE.exec(openerPrefix);
  const readNumber = ordinalMatch ? READ_ORDINALS[ordinalMatch[1].toLowerCase()] : null;
  const shaMatch = /Li o commit\s+`([0-9a-f]{7,40})`/i.exec(headerLine);
  const reviewedSha = shaMatch ? shaMatch[1].toLowerCase() : null;
  const blockersMatch = /(\d+)\s+(?:achados?\s+)?(?:bloqueantes?|bloqueiam?|bloqueios?)\b/i.exec(headerLine);
  const notesMatch = /(\d+)\s+nota(?:s)?\b/i.exec(headerLine);
  const explicitClean = /\*\*Nenhum achado(?:\s+que\s+bloqueie|\s+novo)?\.?\*\*/i.test(headerLine) || /\b0\s+achados?\b/i.test(headerLine);
  const blockersCount = blockersMatch ? Number(blockersMatch[1]) : explicitClean ? 0 : null;
  const notesCount = notesMatch ? Number(notesMatch[1]) : 0;

  return {
    kind: 'review',
    author,
    createdAt,
    url,
    firstLine: displayFirstLine,
    body,
    isTier3,
    readNumber,
    reviewedSha,
    blockersCount: blockersCount ?? 0,
    blockersParsed: blockersCount !== null,
    notesCount,
  };
}

export function parseIndependentReview(comment, authorLogin) {
  if (!authorLogin || comment?.author?.login !== authorLogin) return null;
  const [marker, line] = String(comment.body ?? '').split(/\r?\n/, 2);
  if (!INDEPENDENT_MARKER || marker !== INDEPENDENT_MARKER) return null;
  try {
    const r = JSON.parse(line);
    if (typeof r.head === 'string' && /^[a-f0-9]{40}$/.test(r.head) && ['openai', 'google'].includes(r.provider) &&
      typeof r.model === 'string' && /^[a-z0-9._:-]{1,100}$/i.test(r.model) &&
      Number.isSafeInteger(r.blockers) && r.blockers >= 0 && [1, 2, 3].includes(r.tier) &&
      Number.isInteger(r.round) && r.round >= 1 && r.round <= MAX_READS) return r;
  } catch {}
  return null;
}

export function isClaudeTriggerComment(comment) {
  const author = String(comment?.author?.login ?? '').toLowerCase();
  if (CLAUDE_AUTHORS.has(author)) return false;
  const body = String(comment?.body ?? '');
  return /(^|\s)@claude\s+review\b/i.test(body);
}

export function computeEffectiveSince(pr, explicitSince = null) {
  if (explicitSince) {
    const ms = Date.parse(explicitSince);
    return Number.isNaN(ms) ? 0 : ms;
  }
  const commitTime = Date.parse(pr?.latestCommitDate ?? '') || 0;
  const triggerTimes = (pr?.comments ?? [])
    .filter(isClaudeTriggerComment)
    .map((c) => Date.parse(c.createdAt ?? '') || 0);
  const latestTrigger = triggerTimes.length > 0 ? Math.max(...triggerTimes) : 0;
  // Tolerancia de 15s no commitTime (commits locais podem ter clock skew pequeno vs GitHub)
  const commitFloor = commitTime > 0 ? commitTime - 15_000 : 0;
  return Math.max(commitFloor, latestTrigger);
}

export function summarizeChecks(rollup = []) {
  const pending = [];
  const failed = [];
  const passed = [];
  let claudeReviewStatus = null;
  let claudeReviewConclusion = null;
  let claudeReviewUrl = null;

  for (const check of rollup) {
    if (!check) {
      failed.push({ name: 'check', conclusion: 'UNKNOWN', url: null });
      continue;
    }
    // GitHub conserva cancelamentos antigos ao lado do job que os substituiu.
    if (check.conclusion === 'CANCELLED' && check.workflowName && rollup.some((retry) =>
      retry?.workflowName === check.workflowName && retry.name === check.name &&
      retry.status === 'COMPLETED' && retry.conclusion === 'SUCCESS' &&
      Date.parse(retry.startedAt) > Date.parse(check.startedAt)
    )) continue;
    const name = check.name || check.context || 'check';
    const status = String(check.status || check.state || '').toUpperCase();
    const conclusion = String(check.conclusion || '').toUpperCase();
    const isClaudeCheck = /^(review|claude review)$/i.test(name);

    if (isClaudeCheck) {
      claudeReviewStatus = status;
      claudeReviewConclusion = conclusion;
      claudeReviewUrl = check.detailsUrl || check.targetUrl || null;
    }

    if (ACTIVE_STATUSES.has(status)) {
      pending.push({ name, status, url: check.detailsUrl || check.targetUrl || null });
    } else if ((status === 'SUCCESS' && !conclusion) || (status === 'COMPLETED' && ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(conclusion))) {
      passed.push({ name, conclusion: conclusion || status });
    } else {
      failed.push({ name, conclusion: conclusion || status || 'UNKNOWN', url: check.detailsUrl || check.targetUrl || null });
    }
  }
  return { pending, failed, passed, claudeReviewStatus, claudeReviewConclusion, claudeReviewUrl };
}

export function evaluateReviewSnapshot(snapshot, explicitSince = null) {
  const headSha = String(snapshot.headRefOid ?? '').toLowerCase();
  const effectiveSince = computeEffectiveSince(snapshot, explicitSince);

  const parsedComments = (snapshot.comments ?? [])
    .map(parseReviewComment)
    .filter(Boolean);

  const readCount = reviewHistory(snapshot).count;

  const latestTrigger = Math.max(
    0,
    ...(snapshot.comments ?? []).filter(isClaudeTriggerComment).map((c) => Date.parse(c.createdAt ?? '') || 0),
  );

  // O horario delimita o pedido de leitura. So o SHA do parecer identifica o codigo lido.
  const requestTime = Math.max(latestTrigger, explicitSince ? effectiveSince : 0);
  const latestEvent = parsedComments.filter((event) => {
    const createdMs = Date.parse(event.createdAt ?? '') || 0;
    return createdMs >= requestTime && (event.kind === 'review' || createdMs >= effectiveSince);
  }).at(-1) ?? null;
  const checks = summarizeChecks(snapshot.statusCheckRollup ?? []);
  const workflowRuns = (snapshot.claudeWorkflowRuns ?? []).filter((run) => {
    const ev = String(run.event ?? '').toLowerCase();
    if (ev === 'pull_request' && run.headSha && headSha) {
      return String(run.headSha).toLowerCase() === headSha;
    }
    if (ev === 'issue_comment') {
      const createdMs = Date.parse(run.createdAt ?? '') || 0;
      return latestTrigger > 0 && createdMs >= latestTrigger && (!snapshot.title || run.displayTitle === snapshot.title);
    }
    return false;
  });
  const reviewRun = workflowRuns.find((run) =>
    String(run.conclusion).toUpperCase() !== 'SKIPPED' &&
    (!run.createdAt || Date.parse(run.createdAt) >= requestTime)
  );
  const reviewPending = ACTIVE_STATUSES.has(String(reviewRun?.status).toUpperCase());
  const reviewFailed = snapshot.claudeWorkflowRuns === null ||
    (reviewRun && (String(reviewRun.status).toUpperCase() !== 'COMPLETED' ||
      String(reviewRun.conclusion).toUpperCase() !== 'SUCCESS')) ||
    checks.failed.some((c) => /^(review|claude review)$/i.test(c.name));

  if (latestEvent?.kind === 'crash') {
    return {
      done: true,
      verdict: 'REVISAO_FALHOU',
      action: `A revisao do Claude nao foi publicada. Confira o run e o limite de leituras.${ALTERNATE_REVIEWER ? ` Para entregas autorizadas, siga ${ALTERNATE_REVIEWER}.` : ''}`,
      readCount,
      headSha,
      comment: latestEvent,
      checks,
    };
  }

  if (latestEvent?.kind === 'seventh_read_refusal') {
    return {
      done: true,
      verdict: CAP_VERDICT,
      action: `Teto de ${MAX_READS} leituras atingido. A ${MAX_READS + 1}a leitura e decisao da pessoa: nao peca outra, prove o ajuste no commit ou escale ao ${APPROVER}.`,
      readCount,
      headSha,
      comment: latestEvent,
      checks,
    };
  }

  if (reviewPending || checks.pending.length > 0) {
    return {
      done: false,
      verdict: 'PENDENTE',
      reason: reviewPending ? 'Revisao automatica em andamento' : `Aguardando checks: ${checks.pending.map((c) => c.name).join(', ')}`,
      readCount, latestEvent, checks,
    };
  }

  if (reviewFailed) {
    return {
      done: true,
      verdict: 'REVISAO_FALHOU',
      action: 'Nao foi possivel confirmar o workflow de revisao. Confira o log antes de prosseguir.',
      readCount, headSha, runUrl: reviewRun?.url ?? checks.claudeReviewUrl, checks,
    };
  }
  if (checks.failed.length > 0) {
    return {
      done: true,
      verdict: 'CHECK_FALHOU',
      action: `Checks com falha ou resultado desconhecido (${checks.failed.map((c) => c.name).join(', ')}). Confira antes de mergear.`,
      readCount, headSha, comment: latestEvent, checks,
    };
  }

  if (!latestEvent) {
    return { done: false, verdict: 'PENDENTE', reason: 'Aguardando comentario de revisao para o commit atual', readCount, checks };
  }

  if (!latestEvent.reviewedSha || !/^[0-9a-f]{40}$/.test(headSha)) {
    return {
      done: true, verdict: 'PARECER_ILEGIVEL',
      action: 'Falta o SHA do parecer ou do PR. Confira a versao lida antes de prosseguir.',
      readCount, headSha, comment: latestEvent, checks,
    };
  }
  if (!headSha.startsWith(latestEvent.reviewedSha)) {
    const capped = readCount >= MAX_READS;
    return {
      done: true, verdict: capped ? CAP_VERDICT : 'REVISAO_DESATUALIZADA',
      action: `Parecer de ${latestEvent.reviewedSha}, PR em ${headSha}. ` + (capped
        ? `Teto de leituras. Prove o ajuste no commit ou escale ao ${APPROVER}.`
        : 'Se nao houver revisao em curso, peca `@claude review` para a versao atual.'),
      readCount, headSha, comment: latestEvent, checks,
    };
  }

  if (snapshot.commits?.some(({ oid }) => oid && oid !== headSha && oid.startsWith(latestEvent.reviewedSha))) {
    return {
      done: true, verdict: 'PARECER_ILEGIVEL',
      action: 'O SHA abreviado identifica mais de um commit no PR. Confira a versao lida.',
      readCount, headSha, comment: latestEvent, checks,
    };
  }

  if (!latestEvent.blockersParsed) {
    return {
      done: true,
      verdict: 'PARECER_ILEGIVEL',
      action: 'O parecer foi publicado, mas a primeira linha nao traz a contagem de bloqueios no formato esperado. Leia o comentario inteiro no PR e decida por ele: nao trate como revisao limpa.',
      readCount,
      headSha,
      comment: latestEvent,
      checks,
    };
  }

  if (latestEvent.blockersCount > 0) {
    if (readCount >= MAX_READS) {
      return {
        done: true,
        verdict: CAP_VERDICT,
        action: `${MAX_READS}a leitura ainda tem ${latestEvent.blockersCount} bloqueio(s). Pare de remendar sintomas: reavalie a premissa ou escale ao ${APPROVER}.`,
        readCount,
        headSha,
        comment: latestEvent,
        checks,
      };
    }
    return {
      done: true,
      verdict: `BLOQUEIOS_LEITURA_${readCount}`,
      action: `${readCount}a leitura trouxe ${latestEvent.blockersCount} bloqueio(s). ${readCount >= 3 ? 'Reavalie a causa antes de corrigir. ' : ''}Apos corrigir e validar, confira se ja ha revisao da nova versao antes de pedir \`@claude review\` (${readCount + 1}a leitura).`,
      readCount,
      headSha,
      comment: latestEvent,
      checks,
    };
  }

  if (latestEvent.isTier3) {
    return {
      done: true,
      verdict: TIER_VERDICT,
      action: `Revisao limpa sem bloqueios, mas classificada como ${TIER_LABEL}. Aguarde sign-off do ${APPROVER} antes de mergear.`,
      readCount,
      headSha,
      comment: latestEvent,
      checks,
    };
  }

  if (!checks.passed.some((check) => check.conclusion === 'SUCCESS')) {
    return {
      done: true, verdict: 'CHECK_FALHOU',
      action: 'Nenhum check bem-sucedido visivel para o commit. Confira os checks antes de mergear.',
      readCount, headSha, comment: latestEvent, checks,
    };
  }

  // Observacao local. Mudancas so nas instrucoes podem ficar fora do escopo do CI.
  const expected = CODE_CHECKS.get(localCloneName(snapshot.repo ?? ''));
  if (expected && !snapshot.statusCheckRollup.some((c) =>
    c.workflowName === expected[0] && c.name === expected[1] &&
    c.status === 'COMPLETED' && c.conclusion === 'SUCCESS'
  )) {
    return {
      done: true, verdict: 'CHECK_NAO_CONFIRMADO',
      action: `Revisao limpa. Confirme se o check ${expected[1]} se aplica e se passou nesta versao.`,
      readCount, headSha, comment: latestEvent, checks,
    };
  }

  if (latestEvent.notesCount > 0) {
    return {
      done: true,
      verdict: 'SO_NOTAS',
      action: `0 bloqueios e ${latestEvent.notesCount} nota(s) nao-bloqueante(s). Avalie as notas e confira autorizacao. Vincule o merge ao SHA revisado com --match-head-commit.`,
      readCount,
      headSha,
      comment: latestEvent,
      checks,
    };
  }

  return {
    done: true,
    verdict: 'LIMPO',
    action: 'Revisao limpa e checks visiveis verdes. Confira autorizacao e use --match-head-commit com o SHA revisado no merge.',
    readCount,
    headSha,
    comment: latestEvent,
    checks,
  };
}

function workflowNameOf(run) {
  return String(run?.workflowName || run?.name || '').trim();
}

function isSpotRerunWorkflow(run) {
  return SPOT_RERUN_WORKFLOWS.has(workflowNameOf(run).toLowerCase());
}

function isCiWorkflow(run) {
  return /^ci$/i.test(workflowNameOf(run));
}

function hasRequiredDeploys(runs, required) {
  return runs.some(isCiWorkflow) && required.every((name) => runs.some((run) => workflowNameOf(run) === name));
}

function isDeployWorkflow(run) {
  return /deploy/i.test(workflowNameOf(run));
}

function isRunFailure(run) {
  const conclusion = String(run?.conclusion ?? '').toUpperCase();
  const status = String(run?.status ?? '').toUpperCase();
  if (ACTIVE_STATUSES.has(status) || (isCiWorkflow(run) && conclusion === 'CANCELLED')) return false;
  return status !== 'COMPLETED' || conclusion !== 'SUCCESS';
}

function isStaleWorkflowRun(run, ciRun) {
  if (!ciRun) return false;
  if (String(run?.event ?? '').toLowerCase() !== 'workflow_run') return false;
  const ciStatus = String(ciRun.status ?? '').toUpperCase();
  if (ACTIVE_STATUSES.has(ciStatus)) return true;
  const runCreatedMs = Date.parse(run.createdAt ?? '');
  const ciUpdatedMs = Date.parse(ciRun.updatedAt ?? '');
  return !Number.isNaN(runCreatedMs) && !Number.isNaN(ciUpdatedMs) && runCreatedMs < ciUpdatedMs - 10_000;
}

function filterRelevantMergeRuns(runs = []) {
  const ciRun = runs.find((run) => {
    const ev = String(run?.event ?? '').toLowerCase();
    if (ev && ev !== 'push') return false;
    if (String(run?.conclusion ?? '').toUpperCase() === 'SKIPPED') return false;
    return isCiWorkflow(run);
  });
  return runs.filter((run) => {
    const wf = workflowNameOf(run).toLowerCase();
    if (IGNORED_MERGE_WORKFLOWS.has(wf)) return false;
    const ev = String(run?.event ?? '').toLowerCase();
    if (ev && IGNORED_MERGE_EVENTS.has(ev)) return false;
    if (String(run?.conclusion ?? '').toUpperCase() === 'SKIPPED') return false;
    if (isStaleWorkflowRun(run, ciRun)) return false;
    return true;
  });
}

function hasSpotRerunCompletedAfter(spotRuns, targetRun) {
  const targetUpdatedMs = Date.parse(targetRun?.updatedAt ?? '');
  if (Number.isNaN(targetUpdatedMs)) return false;
  return spotRuns.some((sr) => {
    const status = String(sr?.status ?? '').toUpperCase();
    const conclusion = String(sr?.conclusion ?? '').toUpperCase();
    if (ACTIVE_STATUSES.has(status) || conclusion === 'SKIPPED') return false;
    const srCreatedMs = Date.parse(sr?.createdAt ?? '');
    return !Number.isNaN(srCreatedMs) && srCreatedMs >= targetUpdatedMs;
  });
}

// The org repo distributes files. A successful sync says nothing about a running service.
function evaluateSync(runs, elapsedSec) {
  const [run] = runs;
  if (!run) {
    return elapsedSec < 60
      ? { done: false, verdict: 'PENDENTE', reason: 'Aguardando sincronização do contrato e das skills.' }
      : { done: true, verdict: 'SEM_WORKFLOW', action: 'Sem sincronização automática. Ela só se aplica a mudanças em skills/ ou contract/.', runs };
  }
  if (run.status !== 'completed') {
    return { done: false, verdict: 'PENDENTE', reason: 'Sincronização em andamento.', runs };
  }
  if (run.conclusion === 'success' && run.mirrors?.length && run.mirrors.every((m) => m.matches)) {
    return { done: true, verdict: 'SYNC_OK', action: 'Contrato e skills conferidos nos destinos para este commit. A instalação local é separada.', runs };
  }
  if (['failure', 'timed_out', 'startup_failure', 'action_required'].includes(run.conclusion)) {
    return { done: true, verdict: 'SYNC_FALHOU', failed: runs, action: 'Confira os destinos que falharam na sincronização.', runs };
  }
  const different = run.mirrors?.filter((m) => !m.matches).map((m) => m.name);
  const action = different?.length ? `Versão divergente em ${different.join(', ')}. Confira se outra versão já a substituiu.`
    : run.unreadable ? 'Não foi possível comparar a fonte com os destinos.'
      : 'Confira a execução da etapa de sincronização deste commit.';
  return { done: true, verdict: 'SYNC_NAO_CONFIRMADA', action, runs };
}

export function evaluateMergeRuns(
  runs = [],
  { repo = '', elapsedSec = 0, ciSuccessAtSec = null, deployGraceSec = 35, failureAtSec = null, spotGraceSec = 20 } = {},
) {
  if (repo === `${ORG}/.github`) return evaluateSync(runs, elapsedSec);
  const spotRerunRuns = runs.filter(isSpotRerunWorkflow);
  const spotRerunActive = spotRerunRuns.some((run) => ACTIVE_STATUSES.has(String(run.status ?? '').toUpperCase()));
  const relevant = filterRelevantMergeRuns(runs);

  if (relevant.length === 0) {
    if (elapsedSec < 60) {
      return { done: false, verdict: 'PENDENTE', reason: 'Aguardando workflows de CI/deploy aparecerem para o commit' };
    }
    return {
      done: true,
      verdict: 'SEM_WORKFLOW',
      action: 'Nenhum workflow de CI/deploy apareceu para este commit na main.',
      runs: relevant,
    };
  }

  const active = relevant.filter((r) => ACTIVE_STATUSES.has(String(r.status ?? '').toUpperCase()));
  const failed = relevant.filter(isRunFailure);
  const cancelledCi = relevant.find(
    (r) => isCiWorkflow(r) && String(r.conclusion ?? '').toUpperCase() === 'CANCELLED',
  );

  const hasRetryableFailure = failed.some((r) => (r.attempt ?? 1) === 1);
  const awaitingSpotGrace =
    hasRetryableFailure &&
    failureAtSec !== null &&
    elapsedSec - failureAtSec < spotGraceSec &&
    failed.some((r) => (r.attempt ?? 1) === 1 && !hasSpotRerunCompletedAfter(spotRerunRuns, r));

  if (failed.length > 0 && hasRetryableFailure && (spotRerunActive || awaitingSpotGrace)) {
    return {
      done: false,
      verdict: 'PENDENTE',
      reason: spotRerunActive
        ? 'Falha detectada, aguardando rerun spot reexecutar job derrubado'
        : 'Falha na tentativa 1; aguardando janela do rerun spot',
      runs: relevant,
    };
  }

  if (failed.length > 0) {
    const isDeployFail = failed.some(isDeployWorkflow);
    return {
      done: true,
      verdict: isDeployFail ? 'DEPLOY_FALHOU' : 'CI_FALHOU',
      action: `Falha em ${failed.map(workflowNameOf).join(', ')}. Verifique o log antes de declarar publicado.`,
      runs: relevant,
      failed,
    };
  }

  if (cancelledCi && spotRerunActive) {
    return {
      done: false,
      verdict: 'PENDENTE',
      reason: 'CI cancelado, aguardando rerun spot verificar queda de runner',
      runs: relevant,
    };
  }

  if (cancelledCi && active.length === 0) {
    return {
      done: true,
      verdict: 'SUPERSEDED',
      action: 'CI cancelado. Se outro merge o substituiu, confira se ele inclui esta mudanca e valide o deploy dessa versao.',
      runs: relevant,
    };
  }

  if (active.length > 0) {
    return {
      done: false,
      verdict: 'PENDENTE',
      reason: `Aguardando: ${active.map((r) => `${workflowNameOf(r)} (${r.status})`).join(', ')}`,
      runs: relevant,
    };
  }

  const hasCi = relevant.some(isCiWorkflow);
  const required = PROD_WORKFLOWS[localCloneName(repo)];
  const apply = APPLY_WORKFLOWS[localCloneName(repo)];
  const hasDeploy = required
    ? hasRequiredDeploys(relevant, required)
    : apply
      ? relevant.some((r) => workflowNameOf(r) === apply.workflow && r.appliedToProd)
      : relevant.some(isDeployWorkflow);
  if (hasCi && !hasDeploy && ciSuccessAtSec !== null && elapsedSec - ciSuccessAtSec < deployGraceSec) {
    return {
      done: false,
      verdict: 'PENDENTE',
      reason: 'CI verde; aguardando workflow de deploy disparar',
      runs: relevant,
    };
  }

  // API e FE pulam a publicacao e o smoke quando a main avanca. O workflow ainda termina verde.
  const deploys = relevant.filter((run) => required?.includes(workflowNameOf(run)));
  if (deploys.some((run) => run.smoke === 'skipped')) {
    return {
      done: true,
      verdict: 'SUPERSEDED',
      action: 'Smoke ignorado. Confirme qual versao inclui a mudanca e acompanhe o deploy dela.',
      runs: relevant,
    };
  }
  if (!hasDeploy || deploys.some((run) => run.smoke !== 'success')) {
    return {
      done: true,
      verdict: 'SEM_DEPLOY',
      action: 'Sem prova de todos os deploys para este commit. Confira os workflows antes de declarar publicado.',
      runs: relevant,
    };
  }
  return {
    done: true,
    verdict: 'PIPELINE_OK',
    action: 'Deploy concluido. Producao ainda nao conferida.',
    runs: relevant,
  };
}

export function classifyProdCheckOutput(output, sha = null) {
  const text = String(output ?? '');
  // So a linha de resultado conta: o cabecalho "== versao que esta atendendo" aparece em toda saida com Grafana.
  const result = /^== resultado\r?\na vers[aã]o ([0-9a-f]{7,40}) (est[aá] atendendo|ainda N[AÃ]O aparece atendendo)/im.exec(text);
  const matches = result && (!sha || sha.toLowerCase().startsWith(result[1].toLowerCase()));
  const serving = Boolean(matches && /^est/i.test(result[2]));
  const notServingYet = matches && !serving;
  // Corpo de uma secao: do cabecalho ate o proximo "==". null quando o cabecalho nao aparece.
  const sectionAfter = (headerRe) => {
    const match = headerRe.exec(text);
    if (!match) return null;
    const rest = text.slice(match.index + match[0].length);
    const end = rest.search(/^==/m);
    return end === -1 ? rest : rest.slice(0, end);
  };
  const ratesBlock = sectionAfter(/^== taxa de respostas 5xx[^\n]*(?:\n|$)/im) ?? '';
  const hasHigh5xx = /:\s*(?:[1-9]\d*(?:\.\d+)?|0\.[1-9]\d*)%/.test(ratesBlock);
  // Falta de leitura nao e erro da versao: o prod-check abre com "nao consegui ler" a linha da consulta que falhou,
  // e uma secao de erros vazia tambem e consulta sem resposta (sem erro, o script escreve "nenhum").
  const errorsBlock = sectionAfter(/^== erros mais frequentes da vers[aã]o[^\n]*(?:\n|$)/im);
  const errorLines = (errorsBlock ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^n[aã]o consegui ler/i.test(line));
  const unread = /^n[aã]o consegui ler/im.test(text) || (errorsBlock !== null && errorsBlock.trim() === '');
  const hasNewErrors = errorLines.length > 0 && !errorLines.every((line) => /^nenhum$/i.test(line));

  if (hasHigh5xx || hasNewErrors) {
    return { verdict: 'PROD_ALERTA', serving, hasHigh5xx, hasNewErrors };
  }
  const incomplete = serving && (!/:\s*\d+(?:\.\d+)?%/m.test(ratesBlock) || !errorsBlock?.trim());
  if (unread || incomplete) {
    return { verdict: 'PROD_NAO_CONFERIDA', serving, hasHigh5xx: false, hasNewErrors: false };
  }
  if (serving) {
    return { verdict: 'PUBLICADO_OK', serving: true, hasHigh5xx: false, hasNewErrors: false };
  }
  if (notServingYet) {
    return { verdict: 'DEPLOY_OK_SEM_METRICAS', serving: false, hasHigh5xx: false, hasNewErrors: false };
  }
  // Sem linha de resultado: o prod-check parou antes (sem Grafana, sem script, timeout) e a producao nao foi conferida.
  return { verdict: 'PROD_NAO_CONFERIDA', serving: false, hasHigh5xx: false, hasNewErrors: false };
}

async function ghJson(args) {
  const { stdout } = await execFileAsync('gh', args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  return JSON.parse(stdout);
}

async function fetchPrSnapshot(repo, prNumber) {
  const pr = await ghJson([
    'pr',
    'view',
    String(prNumber),
    '-R',
    repo,
    '--json',
    'author,number,title,url,state,headRefName,baseRefName,headRefOid,mergeable,commits,comments,statusCheckRollup',
  ]);
  const latestCommit = pr.commits?.at(-1);
  const latestCommitDate = latestCommit?.committedDate ?? latestCommit?.authoredDate ?? null;

  let claudeWorkflowRuns = [];
  try {
    claudeWorkflowRuns = await ghJson([
      'run',
      'list',
      '-R',
      repo,
      '--workflow',
      'claude-review.yml',
      '--limit',
      '10',
      '--json',
      'databaseId,status,conclusion,createdAt,event,headSha,displayTitle,url',
    ]);
  } catch {
    claudeWorkflowRuns = null;
  }

  return {
    ...pr,
    repo,
    latestCommitDate,
    claudeWorkflowRuns,
  };
}

export async function resolveMergeSha({ repo, pr, sha }, query = ghJson) {
  if (pr) {
    const target = await query(['pr', 'view', String(pr), '-R', repo, '--json', 'state,baseRefName,mergeCommit']);
    if (target.state !== 'MERGED' || target.baseRefName !== 'main' || !/^[0-9a-f]{40}$/i.test(target.mergeCommit?.oid)) {
      throw new Error(`PR #${pr} sem commit de merge confirmado em main`);
    }
    return target.mergeCommit.oid.toLowerCase();
  }
  if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
  const commit = await query(['api', `repos/${repo}/commits/${sha}`]);
  if (!/^[0-9a-f]{40}$/i.test(commit.sha) || !commit.sha.toLowerCase().startsWith(sha.toLowerCase())) {
    throw new Error(`SHA de merge nao confirmado: ${sha}`);
  }
  return commit.sha.toLowerCase();
}

async function deployLog(repo, runId) {
  try {
    const { stdout } = await execFileAsync('gh', ['run', 'view', String(runId), '-R', repo, '--log'],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch {
    return '';
  }
}

// O CI pode enviar o catálogo antes de terminar. Nesse caso workflow_run aponta para
// outro SHA. O horário restringe a busca. Somente o checkout identifica a versão.
async function findLinkedDeploys(repo, sha, ci, missing, query, readLog) {
  const time = Date.parse(ci.updatedAt);
  if (!Number.isFinite(time)) return [];
  const iso = (offset) => new Date(time + offset).toISOString().replace('.000Z', 'Z');
  const runs = await query(['run', 'list', '-R', repo, '--branch', 'main', '--event', 'workflow_run',
    '--created', `${iso(-10_000)}..${iso(300_000)}`, '--limit', '30', '--json', MERGE_RUN_FIELDS]);
  const linked = [];
  for (const run of runs) {
    if (run.headSha === sha || run.headBranch !== 'main' || !missing.includes(workflowNameOf(run))) continue;
    if (ACTIVE_STATUSES.has(String(run.status).toUpperCase())) {
      linked.push(run);
      continue;
    }
    if (run.conclusion === 'skipped') continue;
    const log = await readLog(repo, run.databaseId);
    const checkout = /^deploy\t[^\t\r\n]+\t\S+\s+ref: ([0-9a-f]{40})\s*$/im.exec(log);
    if (checkout?.[1] === sha) linked.push({ ...run, checkedOutSha: sha });
  }
  return linked;
}

// Compare Git objects at one snapshot of each destination. A green run may have
// copied nothing, or a later push may have overwritten this particular version.
async function checkMirrors(repo, sha, query) {
  const api = (name, path) => query(['api', `repos/${name}/git/${path}`]);
  async function tree(name, ref) {
    const result = await api(name, `trees/${ref}`);
    if (result.truncated) throw new Error('Árvore incompleta');
    return result.tree;
  }
  async function read(name, blob) {
    if (!blob || blob.type !== 'blob' || blob.mode === '120000') throw new Error('Arquivo ausente');
    const data = await api(name, `blobs/${blob.sha}`);
    return Buffer.from(data.content, 'base64').toString('utf8');
  }
  const source = await tree(repo, `${sha}?recursive=1`);
  const file = (path) => read(repo, source.find((item) => item.path === path));
  const [config, contract] = await Promise.all([file('skills/sync-config.json'), file('contract/CONTRACT.md')]);
  const { groups, keep = {} } = JSON.parse(config);
  const targets = new Map();
  for (const { repos, folders, exclude = [] } of Object.values(groups)) {
    for (const name of repos) {
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Destino inválido');
      if (!targets.has(name)) targets.set(name, { folders: [], exclude: [] });
      targets.get(name).folders.push(...folders);
      targets.get(name).exclude.push(...exclude);
    }
  }
  if (!targets.size || !contract.includes('<!-- contract:start')) throw new Error('Fonte inválida');
  return Promise.all([...targets].map(async ([name, target]) => {
    const expected = new Map();
    for (const folder of target.folders) {
      const prefix = `skills/${folder}/`;
      const dirs = source.filter((item) => item.type === 'tree' && item.path.startsWith(prefix) &&
        !item.path.slice(prefix.length).includes('/'));
      if (!dirs.length) throw new Error('Pasta ausente');
      for (const dir of dirs) {
        const skill = dir.path.slice(prefix.length);
        if (!target.exclude.includes(skill)) expected.set(skill, dir.sha);
      }
    }
    const dest = `${ORG}/${name}`;
    const root = await tree(dest, 'main');
    const [agents, claude] = await Promise.all([
      read(dest, root.find((item) => item.path === 'AGENTS.md')),
      tree(dest, root.find((item) => item.path === '.claude').sha),
    ]);
    const skills = await tree(dest, claude.find((item) => item.path === 'skills').sha);
    const actual = new Map(skills.filter((item) => item.type === 'tree').map((item) => [item.path, item.sha]));
    const matches = agents.includes(contract) && expected.size > 0 &&
      [...expected].every(([key, hash]) => actual.get(key) === hash) &&
      [...actual.keys()].every((key) => expected.has(key) || keep[name]?.includes(key));
    return { name, matches };
  }));
}

export async function fetchCommitRuns(repo, sha, query = ghJson, readLog = deployLog) {
  if (repo === `${ORG}/.github`) {
    // Only the push trigger covers every destination. Manual runs may be partial or dry runs.
    const runs = await query(['run', 'list', '-R', repo, '--workflow', 'sync-skills.yml',
      '--commit', sha, '--event', 'push', '--json', MERGE_RUN_FIELDS]);
    const run = runs.find((r) => r.headSha === sha && r.headBranch === 'main' && r.event === 'push');
    if (!run) return [];
    if (run.status !== 'completed' || run.conclusion !== 'success') return [run];
    const details = await query(['run', 'view', String(run.databaseId), '-R', repo, '--json', 'jobs']);
    const synced = details.jobs.some((job) => job.name === 'sync' && job.conclusion === 'success' &&
      job.steps?.some((step) => step.name === 'Sync skills to repos based on config' && step.conclusion === 'success'));
    if (!synced) return [run];
    try {
      return [{ ...run, mirrors: await checkMirrors(repo, sha, query) }];
    } catch {
      return [{ ...run, unreadable: true }];
    }
  }
  const [pushRuns, workflowRuns] = await Promise.all([
    query(['run', 'list', '-R', repo, '--commit', sha, '--event', 'push', '--limit', '30', '--json', MERGE_RUN_FIELDS]),
    query(['run', 'list', '-R', repo, '--commit', sha, '--event', 'workflow_run', '--limit', '100', '--json', MERGE_RUN_FIELDS]),
  ]);
  const seen = new Set();
  const combined = [];
  for (const run of [...pushRuns, ...workflowRuns]) {
    if (run.headSha !== sha || run.headBranch !== 'main') continue;
    const key = run.databaseId ?? `${workflowNameOf(run)}:${run.createdAt ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(run);
  }
  const required = PROD_WORKFLOWS[localCloneName(repo)];
  const exact = filterRelevantMergeRuns(combined);
  const ci = exact.find((r) => isCiWorkflow(r) && r.conclusion === 'success');
  if (ci && required) {
    const missing = required.filter((name) => !exact.some((r) => workflowNameOf(r) === name));
    if (missing.length) combined.push(...await findLinkedDeploys(repo, sha, ci, missing, query, readLog));
  }
  const relevant = filterRelevantMergeRuns(combined);
  const apply = APPLY_WORKFLOWS[localCloneName(repo)];
  if (apply) {
    for (const run of relevant.filter((r) => workflowNameOf(r) === apply.workflow && r.conclusion === 'success')) {
      const details = await query(['run', 'view', String(run.databaseId), '-R', repo, '--json', 'jobs']);
      const prod = details.jobs.find((job) => job.name === apply.job);
      run.appliedToProd = apply.steps.every((name) =>
        prod?.steps?.some((step) => step.name === name && step.conclusion === 'success'));
    }
  }
  if (required && hasRequiredDeploys(relevant, required) && relevant.every((run) => run.conclusion === 'success')) {
    await Promise.all(relevant.filter((run) => required.includes(workflowNameOf(run))).map(async (run) => {
      const details = await query(['run', 'view', String(run.databaseId), '-R', repo, '--json', 'jobs']);
      const deployment = details.jobs.find((job) => job.name === 'deploy');
      run.smoke = deployment?.steps?.find((step) => step.name === 'smoke')?.conclusion;
    }));
  }
  return combined;
}

function findWorkspaceRoot() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.basename(here) === '.agents' ? path.dirname(here) : path.resolve(here, '../..');
}

function resolveCloneDir(repo, explicitClone) {
  if (explicitClone) return explicitClone;
  const candidate = path.join(findWorkspaceRoot(), localCloneName(repo));
  return existsSync(path.join(candidate, '.git')) ? candidate : null;
}

async function runProdCheck(cloneDir, sha) {
  const script = path.resolve(cloneDir, '../.agents/skills/prod-check/scripts/prod-check.sh');
  const fallback = path.resolve(cloneDir, '.claude/skills/prod-check/scripts/prod-check.sh');
  const target = existsSync(script) ? script : existsSync(fallback) ? fallback : null;
  if (!target) return null;
  await execFileAsync('git', ['-C', cloneDir, 'fetch', '-q', 'origin', 'main'], { encoding: 'utf8' }).catch(() => {});
  try {
    const { stdout, stderr } = await execFileAsync('bash', [target, sha], { cwd: cloneDir, encoding: 'utf8', timeout: 60_000 });
    return `${stdout}${stderr}`.trim();
  } catch (error) {
    return `${error.stdout ?? ''}${error.stderr ?? ''}`.trim() || error.message;
  }
}

// Um painel sobrevive à conversa. Capture a identidade antes da espera e confira de novo ao sair.
export async function watchHerdr({ notify, wakePane }, pane = process.env.HERDR_PANE_ID, exec = execFileAsync) {
  const run = (args) => exec('herdr', args, { encoding: 'utf8', timeout: 5000 });
  async function current() {
    if (!pane || wakePane !== pane) return null;
    try {
      const { stdout } = await run(['agent', 'list']);
      const agent = JSON.parse(stdout).result.agents.find((a) => a.pane_id === pane);
      const session = agent?.agent_session;
      if (session?.kind !== 'id' || !session.value) return null;
      return { id: session.value, client: agent.agent, status: agent.agent_status };
    } catch {
      return null;
    }
  }

  const start = await current();
  return async (title, body) => {
    if (notify) await run(['notification', 'show', title, '--body', body]).catch(() => {});
    if (!start) return;
    const end = await current();
    if (end?.id === start.id && end.client === start.client && ['idle', 'done'].includes(end.status)) {
      // O corpo pode conter texto do GitHub. Só o veredito local vai ao agente.
      await run(['agent', 'prompt', pane, title]).catch(() => {});
    }
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatTextOutput(result) {
  const lines = [
    `== pr-watch (${result.mode}) · ${result.repo}${result.pr ? `#${result.pr}` : result.sha ? `@${result.sha.slice(0, 7)}` : ''}`,
    `veredito: ${result.verdict}`,
    `acao: ${result.action ?? result.reason ?? ''}`,
  ];
  if (result.sha || result.headSha) lines.push(`commit: ${result.sha ?? result.headSha}`);
  if (result.prUrl) lines.push(`pr: ${result.prUrl}`);
  if (result.readCount !== undefined) lines.push(`leituras: ${result.readCount}/${MAX_READS}`);
  const reviewComment = result.comment ?? result.latestEvent;
  if (reviewComment?.firstLine) {
    lines.push(`parecer: ${reviewComment.firstLine}`);
    if (reviewComment.url) lines.push(`comentario: ${reviewComment.url}`);
  }
  if (result.comment?.body && result.verdict !== 'LIMPO') {
    lines.push('---');
    lines.push(result.comment.body);
  }
  if (result.failed?.length) {
    lines.push(`falhas: ${result.failed.map((r) => `${r.workflowName || r.name} (${r.url || ''})`).join(', ')}`);
  }
  if (result.prodCheckOutput) {
    lines.push('--- prod-check ---');
    lines.push(result.prodCheckOutput);
  }
  return lines.join('\n');
}

async function runReviewWatch(opts) {
  if (opts.repo === `${ORG}/.github`) {
    return {
      mode: 'review', repo: opts.repo, pr: opts.pr, done: true, verdict: 'SEM_REVISAO_AUTOMATICA',
      action: `Exija revisao independente limpa e os aceites aplicaveis. O agente so pode integrar com autorizacao escrita do ${APPROVER} para este PR e SHA apos a revisao.`,
    };
  }
  const started = Date.now();
  while (true) {
    const snapshot = await fetchPrSnapshot(opts.repo, opts.pr);
    const evaluation = evaluateReviewSnapshot(snapshot, opts.since);
    const elapsedSec = Math.round((Date.now() - started) / 1000);
    if (evaluation.done || opts.once || elapsedSec >= opts.timeoutSec) {
      const verdict = evaluation.done ? evaluation.verdict : opts.once ? evaluation.verdict : 'TIMEOUT';
      const action =
        evaluation.done
          ? evaluation.action
          : opts.once
            ? evaluation.reason
            : `Tempo limite (${opts.timeoutSec}s) atingido sem veredito. Isso nao e falha do trabalho, que pode continuar rodando. Ultimo estado: ${evaluation.reason}. Rode o mesmo comando de novo para seguir esperando.`;
      return {
        mode: 'review',
        repo: opts.repo,
        pr: opts.pr,
        prUrl: snapshot.url,
        elapsedSec,
        ...evaluation,
        verdict,
        action,
      };
    }
    await sleep(opts.intervalSec * 1000);
  }
}

async function runMergeWatch(opts) {
  const sha = await resolveMergeSha(opts);
  const started = Date.now();
  let ciSuccessAtSec = null;
  let failureAtSec = null;

  while (true) {
    const runs = await fetchCommitRuns(opts.repo, sha);
    const elapsedSec = Math.round((Date.now() - started) / 1000);
    const relevant = filterRelevantMergeRuns(runs);
    const ciSucceeded = relevant.some((r) => isCiWorkflow(r) && String(r.conclusion ?? '').toUpperCase() === 'SUCCESS');
    if (ciSucceeded && ciSuccessAtSec === null) ciSuccessAtSec = elapsedSec;
    const hasFailure = relevant.some(isRunFailure);
    if (hasFailure && failureAtSec === null) failureAtSec = elapsedSec;
    if (!hasFailure) failureAtSec = null;

    const evaluation = evaluateMergeRuns(runs, {
      repo: opts.repo,
      elapsedSec,
      ciSuccessAtSec,
      failureAtSec: opts.once ? null : failureAtSec,
    });
    if (evaluation.done || opts.once || elapsedSec >= opts.timeoutSec) {
      let verdict = evaluation.done ? evaluation.verdict : opts.once ? evaluation.verdict : 'TIMEOUT';
      let action =
        evaluation.done
          ? evaluation.action
          : opts.once
            ? evaluation.reason
            : `Tempo limite (${opts.timeoutSec}s) atingido sem veredito. Isso nao e falha do trabalho, que pode continuar rodando. Ultimo estado: ${evaluation.reason}. Rode o mesmo comando de novo para seguir esperando.`;
      let prodCheckOutput = null;

      if (verdict === 'PIPELINE_OK' && !opts.noProdCheck) {
        const cloneDir = resolveCloneDir(opts.repo, opts.clone);
        if (!cloneDir) {
          verdict = 'PROD_NAO_CONFERIDA';
          action = 'Deploy concluido, clone local ausente. Informe --clone para conferir a producao.';
        } else {
          prodCheckOutput = await runProdCheck(cloneDir, sha);
          let classified = classifyProdCheckOutput(prodCheckOutput, sha);
          if (classified.verdict === 'DEPLOY_OK_SEM_METRICAS' && !opts.once && METRICS_WAIT_REPOS.has(localCloneName(opts.repo))) {
            await sleep(45_000);
            prodCheckOutput = await runProdCheck(cloneDir, sha);
            classified = classifyProdCheckOutput(prodCheckOutput, sha);
          }
          verdict = classified.verdict;
          action =
            verdict === 'PUBLICADO_OK'
              ? 'Deploy concluido e versao nova atendendo sem aumento de erro.'
              : verdict === 'PROD_ALERTA'
                ? 'Deploy concluido, mas prod-check apontou erro/5xx na versao nova. Investigue imediatamente.'
                : verdict === 'PROD_NAO_CONFERIDA'
                  ? 'Deploy concluido, producao nao conferida: o prod-check nao leu tudo (sem acesso ao Grafana, consulta que falhou ou tempo esgotado; veja a saida do prod-check). Nao reporte como publicado.'
                : 'CI e deploy concluidos; repo sem metricas proprias ou rollout ainda em propagacao (ver prod-check).';
        }
      }

      return {
        mode: 'merge',
        repo: opts.repo,
        pr: opts.pr,
        sha,
        elapsedSec,
        ...evaluation,
        verdict,
        action,
        prodCheckOutput,
      };
    }
    await sleep(opts.intervalSec * 1000);
  }
}

async function main() {
  if (!ORG) throw new Error(`falta a configuracao da org em ${CONFIG_FILE}. Rode bash org-github/workspace/setup.sh.`);
  const opts = parseArgs(process.argv);
  if (opts.help) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return;
  }
  const finish = await watchHerdr(opts);
  const result = opts.mode === 'review' ? await runReviewWatch(opts) : await runMergeWatch(opts);
  if (opts.notify || opts.wakePane) {
    const target = result.pr ? `${result.repo}#${result.pr}` : `${result.repo}@${String(result.sha ?? '').slice(0, 7)}`;
    await finish(`pr-watch: ${result.verdict} (${target})`, result.action ?? '');
  }
  process.stdout.write(`${opts.json ? JSON.stringify(result, null, 2) : formatTextOutput(result)}\n`);
  const failureVerdicts = new Set(['REVISAO_FALHOU', 'REVISAO_DESATUALIZADA', 'PARECER_ILEGIVEL', 'CHECK_FALHOU', 'CI_FALHOU', 'DEPLOY_FALHOU', 'PROD_ALERTA', 'SYNC_FALHOU', 'SYNC_NAO_CONFIRMADA', 'TIMEOUT']);
  if (failureVerdicts.has(result.verdict)) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`pr-watch: ${error.message}\n`);
    process.exitCode = 2;
  });
}
