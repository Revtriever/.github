#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

export let ORG = '';
export let REPOS = [];
export let REPO_GITHUB_NAMES = {};

export function useConfig(config) {
  ORG = typeof config?.org === 'string' ? config.org : '';
  REPO_GITHUB_NAMES = { ...(config?.repoAliases ?? {}) };
  REPOS = [...new Set([...(config?.repos ?? []), ...Object.keys(REPO_GITHUB_NAMES)])];
}

useConfig(loadConfig());

const BOT_LOGINS = new Set(['dependabot', 'app/dependabot', 'renovate', 'github-actions']);

const HELP_TEXT = `Uso: node .agents/in-flight.mjs [opções]

Mostra ao vivo worktrees, PRs abertas, milestones em voo, issues com decisão e agentes no Herdr.

Opções:
  --offline             Não consulta o GitHub
  --repo <nome>         Filtra para um repositório (nome do clone ou do GitHub, ex.: .github)
  --all-bots            Lista PRs de bots individualmente
  --no-herdr            Não consulta sessões do Herdr
  --workspace <pasta>   Define a pasta de trabalho manualmente
  --json                Saída estruturada em JSON
  -h, --help            Mostra esta ajuda`;

function baseGraphqlFields(targetGhRepo = null) {
  const scope = targetGhRepo ? `repo:${ORG}/${targetGhRepo}` : `org:${ORG}`;
  return `
  viewer { login }
  openPrs: search(query: ${JSON.stringify(`${scope} is:pr is:open`)}, type: ISSUE, first: 60) {
    issueCount
    nodes {
      ... on PullRequest {
        number
        title
        isDraft
        updatedAt
        headRefName
        baseRefName
        reviewDecision
        author { login }
        repository { name }
        reviewRequests(first: 10) {
          nodes {
            requestedReviewer {
              ... on User { login }
            }
          }
        }
        comments(last: 15) {
          nodes {
            author { login }
            body
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup { state }
            }
          }
        }
      }
    }
  }
  decisions: search(query: ${JSON.stringify(`${scope} is:issue is:open label:decisão`)}, type: ISSUE, first: 30) {
    issueCount
    nodes {
      ... on Issue {
        number
        title
        updatedAt
        author { login }
        repository { name }
      }
    }
  }
`;
}

export function parseArgs(argv) {
  const options = {
    offline: false,
    repo: null,
    allBots: false,
    noHerdr: false,
    workspace: null,
    asJson: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--offline') options.offline = true;
    else if (arg === '--all-bots') options.allBots = true;
    else if (arg === '--no-herdr') options.noHerdr = true;
    else if (arg === '--json') options.asJson = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '--repo' || arg.startsWith('--repo=')) {
      const value = arg.includes('=') ? arg.slice('--repo='.length) : argv[(i += 1)];
      if (!value || value.startsWith('-')) throw new Error('Falta o valor de --repo');
      options.repo = value;
    } else if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const value = arg.includes('=') ? arg.slice('--workspace='.length) : argv[(i += 1)];
      if (!value || value.startsWith('-')) throw new Error('Falta o valor de --workspace');
      options.workspace = value;
    } else {
      throw new Error(`Opção desconhecida: ${arg}`);
    }
  }
  return options;
}

export function resolveWorkspace(scriptPath, cwd = process.cwd(), envWorkspace = process.env.AGENTS_WORKSPACE) {
  if (envWorkspace) return path.resolve(envWorkspace);
  let resolved = path.resolve(scriptPath);
  try {
    resolved = realpathSync(resolved);
  } catch {
    resolved = path.resolve(scriptPath);
  }
  const parent = path.dirname(resolved);
  const grandParent = path.dirname(parent);
  if (path.basename(parent) === '.agents') return grandParent;
  if (path.basename(parent) === 'local' && path.basename(grandParent) === '.agents') {
    return path.dirname(grandParent);
  }
  if (path.basename(parent) === 'workspace' && path.basename(grandParent) === 'org-github') {
    return path.dirname(grandParent);
  }
  return path.resolve(cwd);
}

async function runCmd(command, args, timeoutMs = 10000) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 127,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? error.message ?? '',
    };
  }
}

export function humanAge(timestampSeconds, nowSeconds = Date.now() / 1000) {
  if (timestampSeconds == null || Number.isNaN(timestampSeconds)) return '?';
  const diff = Math.max(0, Math.floor(nowSeconds - timestampSeconds));
  if (diff < 90) return 'agora';
  if (diff < 3600) return `há ${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `há ${Math.floor(diff / 3600)}h`;
  return `há ${Math.floor(diff / 86400)}d`;
}

function parseIsoSeconds(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms / 1000;
}

export function summarizeChangedAreas(statusLines) {
  const areas = new Map();
  for (const line of statusLines) {
    if (line.length < 4) continue;
    let rawPath = line.slice(3).trim();
    if (rawPath.includes(' -> ')) rawPath = rawPath.split(' -> ')[1];
    rawPath = rawPath.replace(/^"|"$/g, '');
    const parts = rawPath.split('/').filter(Boolean);
    const key = parts.length >= 3 ? parts.slice(0, 3).join('/') : parts.length >= 2 ? parts.slice(0, 2).join('/') : rawPath;
    areas.set(key, (areas.get(key) ?? 0) + 1);
  }
  return [...areas.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([key, count]) => (count > 1 ? `${key}(${count})` : key));
}

export function parseWorktreeList(porcelainOutput) {
  const entries = [];
  let currentPath = null;
  let currentBranch = '(detached)';
  for (const line of `${porcelainOutput}\n`.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length).trim();
      currentBranch = '(detached)';
    } else if (line.startsWith('branch ')) {
      currentBranch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    } else if (line === '' && currentPath !== null) {
      entries.push({ path: currentPath, branch: currentBranch });
      currentPath = null;
    }
  }
  return entries;
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function inspectWorktree(repoFolder, ghRepo, wtPath, branch, isMainClone) {
  const shortPath = isMainClone ? repoFolder : `${path.basename(path.dirname(wtPath))}/${path.basename(wtPath)}`;
  if (!existsSync(wtPath)) {
    return {
      repo: repoFolder,
      ghRepo,
      path: path.resolve(wtPath),
      shortPath,
      branch,
      isMainClone,
      missingOnDisk: true,
      headOid: null,
      statusError: null,
      dirtyCount: 0,
      dirtyAreas: [],
      lastTs: null,
      aheadMain: null,
      inOriginMain: false,
    };
  }

  const [statusRes, commitInfoRes, aheadRes] = await Promise.all([
    runCmd(
      'git',
      ['-C', wtPath, '-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'],
      5000,
    ),
    runCmd('git', ['-C', wtPath, 'log', '-1', '--format=%H %ct'], 5000),
    isMainClone
      ? Promise.resolve({ code: 1, stdout: '' })
      : runCmd('git', ['-C', wtPath, 'rev-list', '--count', 'origin/main..HEAD'], 5000),
  ]);

  const statusError = statusRes.code === 0 ? null : statusRes.stderr.trim() || 'git status falhou';
  const statusLines =
    statusError === null ? statusRes.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0) : [];
  const dirtyCount = statusError === null ? statusLines.length : null;

  const [rawOid, rawCt] = commitInfoRes.code === 0 ? commitInfoRes.stdout.trim().split(/\s+/) : [];
  const headOid = rawOid && /^[0-9a-f]{40}$/i.test(rawOid) ? rawOid : null;
  let lastTs = rawCt && /^\d+$/.test(rawCt) ? Number(rawCt) : null;

  for (const line of statusLines.slice(0, 20)) {
    let rel = line.slice(3).trim();
    if (rel.includes(' -> ')) rel = rel.split(' -> ')[1];
    rel = rel.replace(/^"|"$/g, '');
    try {
      const mtime = statSync(path.join(wtPath, rel)).mtimeMs / 1000;
      if (lastTs === null || mtime > lastTs) lastTs = mtime;
    } catch {
      continue;
    }
  }

  let aheadMain = null;
  let inOriginMain = false;
  if (!isMainClone && aheadRes.code === 0 && /^\d+$/.test(aheadRes.stdout.trim())) {
    aheadMain = Number(aheadRes.stdout.trim());
    inOriginMain = aheadMain === 0;
  }

  return {
    repo: repoFolder,
    ghRepo,
    path: safeRealpath(wtPath),
    shortPath,
    branch,
    isMainClone,
    missingOnDisk: false,
    headOid,
    statusError,
    dirtyCount,
    dirtyAreas: dirtyCount ? summarizeChangedAreas(statusLines) : [],
    lastTs,
    aheadMain,
    inOriginMain,
  };
}

async function scanRepoWorktrees(workspace, repoFolder) {
  const repoPath = path.join(workspace, repoFolder);
  if (!existsSync(path.join(repoPath, '.git'))) return { mainClone: null, linked: [] };
  const ghRepo = REPO_GITHUB_NAMES[repoFolder] ?? repoFolder;
  const listRes = await runCmd('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'], 5000);
  if (listRes.code !== 0) return { mainClone: null, linked: [] };

  const realRepo = safeRealpath(repoPath);
  const entries = parseWorktreeList(listRes.stdout);
  const inspected = await Promise.all(
    entries.map((entry) =>
      inspectWorktree(repoFolder, ghRepo, entry.path, entry.branch, safeRealpath(entry.path) === realRepo),
    ),
  );

  const mainClone = inspected.find((item) => item.isMainClone) ?? null;
  const linked = inspected.filter((item) => !item.isMainClone);
  return { mainClone, linked };
}

export function buildGraphqlQuery(worktrees, targetGhRepo = null) {
  const byRepo = new Map();
  worktrees.forEach((wt, idx) => {
    if (!wt.branch || wt.branch === '(detached)') return;
    const list = byRepo.get(wt.ghRepo) ?? [];
    list.push([idx, wt.branch]);
    byRepo.set(wt.ghRepo, list);
  });

  const extraBlocks = [];
  let repoIdx = 0;
  for (const [ghRepo, items] of byRepo.entries()) {
    const prFields = items
      .map(
        ([wtIdx, branch]) =>
          `      wt_${wtIdx}: pullRequests(headRefName: ${JSON.stringify(branch)}, last: 1) { nodes { number state baseRefName headRefOid mergedAt } }`,
      )
      .join('\n');
    extraBlocks.push(
      `  repo_${repoIdx}: repository(owner: ${JSON.stringify(ORG)}, name: ${JSON.stringify(ghRepo)}) {\n${prFields}\n  }`,
    );
    repoIdx += 1;
  }

  return `query {\n${baseGraphqlFields(targetGhRepo)}${extraBlocks.join('\n')}\n}`;
}

async function fetchGithub(worktrees, targetGhRepo = null) {
  const query = buildGraphqlQuery(worktrees, targetGhRepo);
  const res = await runCmd('gh', ['api', 'graphql', '-f', `query=${query}`], 15000);
  if (res.code !== 0) return { data: null, error: res.stderr.trim() || 'gh api graphql falhou' };
  try {
    const parsed = JSON.parse(res.stdout);
    return { data: parsed.data ?? null, error: null };
  } catch (error) {
    return { data: null, error: `JSON inválido do GitHub: ${error.message}` };
  }
}

export function parseHerdrSessions(output) {
  const running = [];
  for (const line of output.split(/\r?\n/).slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === 'running') running.push(parts[0]);
  }
  return running;
}

async function fetchHerdr(workspace) {
  const sessRes = await runCmd('herdr', ['session', 'list'], 4000);
  if (sessRes.code !== 0) return { agents: [], sessions: [] };

  const runningSessions = parseHerdrSessions(sessRes.stdout);
  if (runningSessions.length === 0) return { agents: [], sessions: [] };

  const wsReal = safeRealpath(workspace);
  const perSession = await Promise.all(
    runningSessions.map(async (session) => {
      const res = await runCmd('herdr', ['--session', session, 'agent', 'list'], 4000);
      if (res.code !== 0) return [];
      try {
        const parsed = JSON.parse(res.stdout);
        const list = parsed?.result?.agents ?? [];
        const matched = [];
        for (const agent of list) {
          const cwd = agent.cwd ? safeRealpath(String(agent.cwd)) : '';
          const fg = agent.foreground_cwd ? safeRealpath(String(agent.foreground_cwd)) : '';
          const activeCwd = fg || cwd;
          const insideWorkspace =
            isSameOrInside(cwd, wsReal) || isSameOrInside(fg, wsReal);
          if (!insideWorkspace) continue;
          matched.push({
            session,
            kind: agent.agent ?? '?',
            name: agent.name ?? null,
            status: agent.agent_status ?? 'unknown',
            paneId: agent.pane_id ?? '?',
            tabId: agent.tab_id ?? '?',
            cwd: activeCwd,
            title: agent.terminal_title_stripped ?? '',
          });
        }
        return matched;
      } catch {
        return [];
      }
    }),
  );

  return { agents: perSession.flat(), sessions: runningSessions };
}

function isSameOrInside(candidate, base) {
  if (!candidate || !base) return false;
  return candidate === base || candidate.startsWith(`${base}${path.sep}`);
}

export function ciLabel(pr) {
  const state = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  const labels = {
    SUCCESS: 'CI ok',
    FAILURE: 'CI falhou',
    ERROR: 'CI erro',
    PENDING: 'CI rodando',
    EXPECTED: 'CI pendente',
  };
  return labels[state] ?? 'sem CI';
}

const REVIEW_COMMENT_RE =
  /^(?:\*\*Rodada de QA:|(?:Primeira|Segunda|Terceira|Quarta|Quinta|Sexta|Sétima) leitura|\*\*Nenhum achado|Li o commit|\*\*Revisão (?:independente|cega)|Revisão (?:independente|cega))/im;
const CLAUDE_FAILED_REVIEW_RE = /^\*\*Revisão do Claude não publicada\.\*\*/;

export function reviewCommentKind(pr) {
  const comments = pr?.comments?.nodes ?? [];
  let hasIndependent = false;
  for (const comment of comments) {
    const body = String(comment?.body ?? '').trim();
    if (!body || CLAUDE_FAILED_REVIEW_RE.test(body)) continue;
    const login = comment?.author?.login ?? '';
    if (login === 'claude' || login === 'claude[bot]') return 'claude';
    if (REVIEW_COMMENT_RE.test(body)) hasIndependent = true;
  }
  return hasIndependent ? 'independent' : null;
}

export function reviewLabel(pr) {
  const reqs = (pr?.reviewRequests?.nodes ?? [])
    .map((node) => node?.requestedReviewer?.login)
    .filter(Boolean);
  const parts = [];
  if (pr?.reviewDecision === 'APPROVED') parts.push('aprovado');
  else if (pr?.reviewDecision === 'CHANGES_REQUESTED') parts.push('alterações pedidas');
  else {
    const commentKind = reviewCommentKind(pr);
    if (commentKind === 'claude') parts.push('revisado (claude)');
    else if (commentKind === 'independent') parts.push('revisado');
  }
  if (reqs.length > 0) parts.push(`review: ${reqs.map((r) => `@${r}`).join(',')}`);
  return parts.length > 0 ? parts.join(' | ') : 'sem review';
}

function truncate(text, limit = 72) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
}

export function filterAgentsForRepo(agents, repoPaths) {
  return agents.filter((agent) => repoPaths.some((base) => isSameOrInside(agent.cwd, base)));
}

function hasSameTip(wt, hist) {
  return Boolean(wt.headOid && hist?.headRefOid && wt.headOid === hist.headRefOid);
}

function formatAheadMain(aheadMain) {
  if (aheadMain === null || aheadMain === undefined) return 'contagem indisponível';
  return aheadMain > 0 ? `+${aheadMain} commits` : '0 commits';
}

export function enrichWorktrees(worktrees, { openPrs, ghData, herdrAgents, offline }) {
  const openPrByBranch = new Map();
  for (const pr of openPrs) {
    if (pr?.repository?.name && pr?.headRefName) {
      openPrByBranch.set(`${pr.repository.name}:${pr.headRefName}`, pr);
    }
  }

  const wtHistory = new Map();
  if (ghData) {
    for (const [key, val] of Object.entries(ghData)) {
      if (!key.startsWith('repo_') || !val || typeof val !== 'object') continue;
      for (const [wKey, wVal] of Object.entries(val)) {
        if (!wKey.startsWith('wt_') || !wVal?.nodes?.length) continue;
        wtHistory.set(Number(wKey.slice(3)), wVal.nodes.at(-1));
      }
    }
  }

  return worktrees.map((wt, idx) => {
    const key = `${wt.ghRepo}:${wt.branch}`;
    const agents = herdrAgents.filter((agent) => isSameOrInside(agent.cwd, wt.path));
    const hasAgent = agents.length > 0;
    if (wt.missingOnDisk) {
      return { ...wt, agents, state: 'missing', pr: null };
    }
    if (wt.statusError) {
      return { ...wt, agents, state: 'status_error', pr: null };
    }
    if (openPrByBranch.has(key)) {
      const pr = openPrByBranch.get(key);
      return {
        ...wt,
        agents,
        state: 'open_pr',
        pr: {
          number: pr.number,
          author: pr.author?.login ?? '?',
          base: pr.baseRefName ?? '',
          ci: ciLabel(pr),
        },
      };
    }
    const hist = wtHistory.get(idx);
    const sameTip = hasSameTip(wt, hist);
    if (hist?.state === 'OPEN' && sameTip) {
      return {
        ...wt,
        agents,
        state: 'open_pr',
        pr: {
          number: hist.number,
          author: '?',
          base: hist.baseRefName ?? '',
          ci: 'CI desconhecido',
        },
      };
    }
    if (hist?.state === 'MERGED' && sameTip) {
      let state = 'orphan_merged';
      if (wt.dirtyCount > 0) state = 'merged_but_dirty';
      else if (hasAgent) state = 'merged_with_agent';
      return {
        ...wt,
        agents,
        state,
        pr: { number: hist.number, base: hist.baseRefName ?? '' },
      };
    }
    if (hist?.state === 'CLOSED' && sameTip) {
      return {
        ...wt,
        agents,
        state: 'closed_pr',
        pr: { number: hist.number, base: hist.baseRefName ?? '' },
      };
    }
    if (wt.inOriginMain && wt.dirtyCount === 0) {
      if (hasAgent) return { ...wt, agents, state: 'in_use', pr: null };
      return { ...wt, agents, state: offline ? 'offline' : 'no_commits_ahead', pr: null };
    }
    return { ...wt, agents, state: offline ? 'offline' : 'local_only', pr: null };
  });
}

export function deriveActiveMilestones(openPrs, worktrees) {
  const milestones = {};
  const ensure = (slug) => {
    if (!milestones[slug]) milestones[slug] = { prs: [], worktrees: [] };
    return milestones[slug];
  };
  for (const pr of openPrs) {
    for (const ref of [pr.baseRefName ?? '', pr.headRefName ?? '']) {
      if (!ref.startsWith('milestone/')) continue;
      const slug = ref.slice('milestone/'.length);
      ensure(slug).prs.push(`${pr.repository.name}#${pr.number}`);
    }
  }
  for (const wt of worktrees) {
    if (!wt.branch.startsWith('milestone/')) continue;
    const slug = wt.branch.slice('milestone/'.length);
    ensure(slug).worktrees.push(wt.shortPath);
  }
  for (const entry of Object.values(milestones)) {
    entry.prs = [...new Set(entry.prs)].sort();
    entry.worktrees = [...new Set(entry.worktrees)].sort();
  }
  return milestones;
}

export function formatReport(report, { offline = false, allBots = false, noHerdr = false, nowSeconds = Date.now() / 1000 } = {}) {
  const lines = [];
  const stamp = new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(nowSeconds * 1000));

  lines.push(`=== EM VOO (${stamp}) · ${report.workspace} ===`);
  if (report.githubError) lines.push(`[aviso GitHub] ${report.githubError}`);
  if (report.truncationWarnings?.length > 0) {
    lines.push(`[aviso GitHub] resultado truncado: ${report.truncationWarnings.join('; ')}`);
  }

  if (report.cloneWarnings.length > 0) {
    lines.push('\n## Clones principais fora do padrão');
    for (const clone of report.cloneWarnings) {
      const detail = clone.statusError
        ? `erro ao ler status git (${truncate(clone.statusError, 60)})`
        : `${clone.dirtyCount} arq modificados`;
      lines.push(`- ${clone.repo}: branch \`${clone.branch}\` · ${detail}`);
    }
  }

  const milestoneSlugs = Object.keys(report.activeMilestones).sort();
  if (milestoneSlugs.length > 0) {
    lines.push(`\n## Milestones em voo (${milestoneSlugs.length})`);
    for (const slug of milestoneSlugs) {
      const data = report.activeMilestones[slug];
      const parts = [];
      if (data.prs.length > 0) parts.push(`PRs: ${data.prs.join(', ')}`);
      if (data.worktrees.length > 0) parts.push(`wt: ${data.worktrees.join(', ')}`);
      lines.push(`- milestone/${slug} · ${parts.join(' | ')}`);
    }
  }

  lines.push(`\n## Worktrees na máquina (${report.worktrees.length})`);
  if (report.worktrees.length === 0) {
    lines.push('- nenhuma');
  } else {
    const sorted = [...report.worktrees].sort(
      (a, b) => a.repo.localeCompare(b.repo) || a.shortPath.localeCompare(b.shortPath),
    );
    for (const wt of sorted) {
      const age = humanAge(wt.lastTs, nowSeconds);
      const dirtyTxt =
        wt.dirtyCount === null
          ? 'status desconhecido'
          : wt.dirtyCount > 0
            ? `${wt.dirtyCount} sujos (${wt.dirtyAreas.join(', ')})`
            : 'limpa';

      let stateTxt;
      if (wt.state === 'missing') stateTxt = '[ausente no disco — git worktree prune]';
      else if (wt.state === 'status_error') stateTxt = `[erro ao ler status git: ${truncate(wt.statusError, 60)}]`;
      else if (wt.state === 'open_pr') stateTxt = `PR #${wt.pr.number} -> ${wt.pr.base} [${wt.pr.ci}]`;
      else if (wt.state === 'orphan_merged') stateTxt = `[ÓRFÃ · PR #${wt.pr.number} já mesclada — pode remover]`;
      else if (wt.state === 'merged_with_agent') stateTxt = `[PR #${wt.pr.number} mesclada · agente ainda na pasta]`;
      else if (wt.state === 'merged_but_dirty') stateTxt = `[PR #${wt.pr.number} mesclada, mas há arquivos locais]`;
      else if (wt.state === 'closed_pr') stateTxt = `[PR #${wt.pr.number} fechada sem merge]`;
      else if (wt.state === 'in_use') stateTxt = 'sessão ativa na worktree';
      else if (wt.state === 'no_commits_ahead') stateTxt = '0 commits à frente de origin/main';
      else if (wt.state === 'offline') stateTxt = `offline (${formatAheadMain(wt.aheadMain)})`;
      else stateTxt = `sem PR (${formatAheadMain(wt.aheadMain)})`;

      const agentTxt =
        wt.agents.length > 0
          ? ` · agente: ${wt.agents.map((a) => `${a.kind}(${a.status}@${a.paneId})`).join(', ')}`
          : '';
      lines.push(`- ${wt.shortPath} [${wt.branch}] · ${dirtyTxt} · ${age} · ${stateTxt}${agentTxt}`);
    }
  }

  if (!offline && !report.githubError) {
    const myPrs = report.openPrs.filter((pr) => (pr.author?.login ?? '') === report.viewer);
    const otherHumanPrs = report.openPrs.filter((pr) => {
      const login = pr.author?.login ?? '';
      return login !== report.viewer && !BOT_LOGINS.has(login);
    });
    const botPrs = report.openPrs.filter((pr) => BOT_LOGINS.has(pr.author?.login ?? ''));

    lines.push(`\n## Suas PRs abertas (${report.viewer || 'você'}: ${myPrs.length})`);
    if (myPrs.length === 0) {
      lines.push('- nenhuma');
    } else {
      for (const pr of myPrs) {
        const draft = pr.isDraft ? 'DRAFT · ' : '';
        const age = humanAge(parseIsoSeconds(pr.updatedAt), nowSeconds);
        lines.push(
          `- ${pr.repository.name}#${pr.number} (${draft}${pr.headRefName} -> ${pr.baseRefName}) · ${ciLabel(pr)} · ${reviewLabel(pr)} · ${age}\n  ${truncate(pr.title, 86)}`,
        );
      }
    }

    if (otherHumanPrs.length > 0 || (botPrs.length > 0 && allBots)) {
      lines.push(`\n## Outras PRs abertas (${otherHumanPrs.length} humanas)`);
      for (const pr of otherHumanPrs) {
        const author = pr.author?.login ?? '?';
        const age = humanAge(parseIsoSeconds(pr.updatedAt), nowSeconds);
        lines.push(
          `- ${pr.repository.name}#${pr.number} (@${author}, ${pr.headRefName} -> ${pr.baseRefName}) · ${ciLabel(pr)} · ${age} · ${truncate(pr.title, 64)}`,
        );
      }
      if (allBots) {
        for (const pr of botPrs) {
          const author = pr.author?.login ?? '?';
          lines.push(
            `- ${pr.repository.name}#${pr.number} (@${author}) · ${ciLabel(pr)} · ${truncate(pr.title, 64)}`,
          );
        }
      }
    }
    if (botPrs.length > 0 && !allBots) {
      const byRepo = new Map();
      for (const pr of botPrs) {
        byRepo.set(pr.repository.name, (byRepo.get(pr.repository.name) ?? 0) + 1);
      }
      const summary = [...byRepo.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([repo, count]) => `${repo}:${count}`)
        .join(', ');
      lines.push(`\n## PRs de bots: ${botPrs.length} (${summary}) — use --all-bots para listar`);
    }

    lines.push(`\n## Aguardando decisão (label: decisão · ${report.decisions.length})`);
    if (report.decisions.length === 0) {
      lines.push('- nenhuma');
    } else {
      for (const decision of report.decisions) {
        const age = humanAge(parseIsoSeconds(decision.updatedAt), nowSeconds);
        lines.push(`- ${decision.repository.name}#${decision.number} (${age}) · ${truncate(decision.title, 80)}`);
      }
    }
  }

  if (!noHerdr && report.herdrAgents.length > 0) {
    const counts = new Map();
    for (const agent of report.herdrAgents) {
      counts.set(agent.status, (counts.get(agent.status) ?? 0) + 1);
    }
    const summary =
      counts.size > 0
        ? [...counts.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([status, count]) => `${status}:${count}`)
            .join(', ')
        : 'nenhum';
    lines.push(`\n## Agentes no Herdr (${report.herdrAgents.length} · ${summary})`);
    for (const agent of report.herdrAgents.filter((a) => a.status === 'working' || a.status === 'blocked')) {
      const label = agent.name || truncate(agent.title, 48) || agent.cwd;
      lines.push(`- [${agent.status}] ${agent.session}/${agent.paneId} (${agent.kind}) · ${label}`);
    }
  }

  return lines.join('\n');
}

export async function collectReport(options, scriptPath = fileURLToPath(import.meta.url)) {
  const workspace = options.workspace ? path.resolve(options.workspace) : resolveWorkspace(scriptPath);
  const repos = REPOS.filter(
    (repo) => !options.repo || repo === options.repo || REPO_GITHUB_NAMES[repo] === options.repo,
  );

  const [repoScans, herdrResult] = await Promise.all([
    Promise.all(repos.map((repo) => scanRepoWorktrees(workspace, repo))),
    options.noHerdr ? Promise.resolve({ agents: [], sessions: [] }) : fetchHerdr(workspace),
  ]);

  const mainClones = repoScans.map((scan) => scan.mainClone).filter(Boolean);
  const rawWorktrees = repoScans.flatMap((scan) => scan.linked);
  const targetGh = options.repo ? (REPO_GITHUB_NAMES[options.repo] ?? options.repo) : null;
  const scopedHerdrAgents = options.repo
    ? filterAgentsForRepo(herdrResult.agents, [
        ...mainClones.map((clone) => clone.path),
        ...rawWorktrees.map((wt) => wt.path),
      ])
    : herdrResult.agents;

  const ghResult = options.offline ? { data: null, error: null } : await fetchGithub(rawWorktrees, targetGh);
  const ghData = ghResult.data;
  const viewer = ghData?.viewer?.login ?? '';
  const openPrs = (ghData?.openPrs?.nodes ?? []).filter(Boolean);
  const decisions = (ghData?.decisions?.nodes ?? []).filter(Boolean);

  const truncationWarnings = [];
  const openPrsTotal = ghData?.openPrs?.issueCount ?? openPrs.length;
  const decisionsTotal = ghData?.decisions?.issueCount ?? decisions.length;
  if (openPrsTotal > openPrs.length) {
    truncationWarnings.push(`PRs abertas (${openPrs.length} de ${openPrsTotal})`);
  }
  if (decisionsTotal > decisions.length) {
    truncationWarnings.push(`decisões (${decisions.length} de ${decisionsTotal})`);
  }

  const worktrees = enrichWorktrees(rawWorktrees, {
    openPrs,
    ghData,
    herdrAgents: scopedHerdrAgents,
    offline: options.offline || Boolean(ghResult.error),
  });

  const activeMilestones = deriveActiveMilestones(openPrs, worktrees);
  const cloneWarnings = mainClones.filter(
    (clone) => clone.branch !== 'main' || (clone.dirtyCount ?? 0) > 0 || Boolean(clone.statusError),
  );

  return {
    workspace,
    viewer,
    githubError: ghResult.error,
    truncationWarnings,
    activeMilestones,
    cloneWarnings,
    worktrees,
    openPrs,
    decisions,
    herdrSessions: herdrResult.sessions,
    herdrAgents: scopedHerdrAgents,
  };
}

async function main() {
  if (!ORG) {
    console.error(`in-flight: falta a configuração da org em ${CONFIG_FILE}. Rode bash org-github/workspace/setup.sh.`);
    return 2;
  }
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(HELP_TEXT);
    return 2;
  }
  if (options.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  const report = await collectReport(options);
  if (options.asJson) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  console.log(formatReport(report, options));
  return 0;
}

const invokedPath = process.argv[1];
if (invokedPath && safeRealpath(invokedPath) === safeRealpath(fileURLToPath(import.meta.url))) {
  main().then((code) => {
    process.exitCode = code;
  });
}
