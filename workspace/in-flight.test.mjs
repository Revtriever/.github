import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  REPOS,
  buildGraphqlQuery,
  deriveActiveMilestones,
  enrichWorktrees,
  filterAgentsForRepo,
  formatReport,
  humanAge,
  parseArgs,
  parseHerdrSessions,
  parseWorktreeList,
  resolveWorkspace,
  reviewLabel,
  summarizeChangedAreas,
  useConfig,
} from './in-flight.mjs';

const scriptPath = fileURLToPath(new URL('./in-flight.mjs', import.meta.url));
const repoRoot = path.resolve(path.dirname(scriptPath), '..');
const fixturePath = path.join(repoRoot, 'test', 'fixtures', 'workspace.example.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
useConfig(fixture);

test('the repos come from the config, with the aliased org repo last', () => {
  assert.deepEqual(REPOS, [...fixture.repos, 'org-github']);
});

let tmpWorkspace;

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

before(() => {
  tmpWorkspace = mkdtempSync(path.join(tmpdir(), 'in-flight-ws-'));
  const bareOrigin = path.join(tmpWorkspace, 'origin.git');
  const cloneDir = path.join(tmpWorkspace, 'acme-api');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bareOrigin]);
  execFileSync('git', ['clone', '-q', bareOrigin, cloneDir]);
  git(cloneDir, ['config', 'user.name', 'Test']);
  git(cloneDir, ['config', 'user.email', 'test@example.com']);
  mkdirSync(path.join(cloneDir, 'src', 'modules', 'deals'), { recursive: true });
  writeFileSync(path.join(cloneDir, 'src', 'modules', 'deals', 'a.ts'), 'export const a = 1;\n');
  git(cloneDir, ['add', '.']);
  git(cloneDir, ['commit', '-q', '-m', 'init']);
  git(cloneDir, ['push', '-q', '-u', 'origin', 'main']);

  const wtDirty = path.join(tmpWorkspace, 'acme-api-wt', 'feat-dirty');
  mkdirSync(path.dirname(wtDirty), { recursive: true });
  git(cloneDir, ['worktree', 'add', '-q', '-b', 'feat/dirty', wtDirty, 'origin/main']);
  writeFileSync(path.join(wtDirty, 'src', 'modules', 'deals', 'a.ts'), 'export const a = 2;\n');
  writeFileSync(path.join(wtDirty, 'src', 'modules', 'deals', 'b.ts'), 'export const b = 3;\n');

  const wtMerged = path.join(tmpWorkspace, 'acme-api-wt', 'clean-on-main');
  git(cloneDir, ['worktree', 'add', '-q', '-b', 'fix/already-main', wtMerged, 'origin/main']);
});

after(() => {
  rmSync(tmpWorkspace, { recursive: true, force: true });
});

test('parseArgs handles flags, equals syntax, and errors', () => {
  assert.deepEqual(parseArgs(['--offline', '--repo', 'acme-api', '--all-bots', '--no-herdr', '--json']), {
    offline: true,
    repo: 'acme-api',
    allBots: true,
    noHerdr: true,
    workspace: null,
    asJson: true,
    help: false,
  });
  assert.equal(parseArgs(['--repo=.github']).repo, '.github');
  assert.equal(parseArgs(['--workspace=/tmp/w']).workspace, '/tmp/w');
  assert.equal(parseArgs(['-h']).help, true);
  assert.throws(() => parseArgs(['--repo']), /--repo/);
  assert.throws(() => parseArgs(['--unknown']), /desconhecida/);
});

test('resolveWorkspace handles env var, installed path, clone path, and fallback', () => {
  assert.equal(resolveWorkspace('/x/.agents/in-flight.mjs', '/cwd', '/env/ws'), path.resolve('/env/ws'));
  assert.equal(resolveWorkspace('/w/.agents/in-flight.mjs', '/cwd', ''), path.resolve('/w'));
  assert.equal(resolveWorkspace('/w/.agents/local/frentes', '/cwd', ''), path.resolve('/w'));
  assert.equal(resolveWorkspace('/w/org-github/workspace/in-flight.mjs', '/cwd', ''), path.resolve('/w'));
  assert.equal(resolveWorkspace('/tmp/other/in-flight.mjs', '/my/cwd', ''), path.resolve('/my/cwd'));
});

test('parseWorktreeList and summarizeChangedAreas parse git output accurately', () => {
  const porcelain = [
    'worktree /ws/acme-api',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /ws/acme-api-wt/card-1',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/feat/card-1',
    '',
    'worktree /ws/acme-api-wt/detached',
    'HEAD 3333333333333333333333333333333333333333',
    'detached',
    '',
  ].join('\n');

  assert.deepEqual(parseWorktreeList(porcelain), [
    { path: '/ws/acme-api', branch: 'main' },
    { path: '/ws/acme-api-wt/card-1', branch: 'feat/card-1' },
    { path: '/ws/acme-api-wt/detached', branch: '(detached)' },
  ]);

  assert.deepEqual(
    summarizeChangedAreas([
      ' M src/modules/deals/a.ts',
      '?? src/modules/deals/b.ts',
      'R  old/file.ts -> docs/regras/deals.md',
      ' M package.json',
      ' M src/core/llm/x.ts',
    ]),
    ['src/modules/deals(2)', 'docs/regras/deals.md', 'package.json'],
  );
});

test('parseHerdrSessions and humanAge format expected values', () => {
  const table = [
    'name                 status   directory',
    'default              stopped  /home/u/.config/herdr',
    'claude               running  /home/u/.config/herdr/sessions/claude',
    'codex                running  /home/u/.config/herdr/sessions/codex',
  ].join('\n');
  assert.deepEqual(parseHerdrSessions(table), ['claude', 'codex']);
  assert.equal(humanAge(1000, 1045), 'agora');
  assert.equal(humanAge(1000, 1300), 'há 5m');
  assert.equal(humanAge(1000, 8200), 'há 2h');
  assert.equal(humanAge(1000, 200000), 'há 2d');
  assert.equal(humanAge(null, 1000), '?');
});

test('buildGraphqlQuery adds per-worktree aliases, repo scoping, issueCount, and escapes branch names', () => {
  const emptyQuery = buildGraphqlQuery([]);
  assert.match(emptyQuery, /viewer \{ login \}/);
  assert.match(emptyQuery, /issueCount/);
  assert.doesNotMatch(emptyQuery, /repo_0:/);

  const scopedQuery = buildGraphqlQuery([], '.github');
  assert.match(scopedQuery, /repo:acme\/\.github is:pr is:open/);
  assert.match(scopedQuery, /repo:acme\/\.github is:issue is:open label:decisão/);

  const query = buildGraphqlQuery([
    { ghRepo: 'acme-fe', branch: 'ci/trava-"contrato"' },
    { ghRepo: 'acme-api', branch: '(detached)' },
  ]);
  assert.match(query, /repo_0: repository\(owner: "acme", name: "acme-fe"\)/);
  assert.match(query, /wt_0: pullRequests\(headRefName: "ci\/trava-\\"contrato\\"", last: 1\)/);
  assert.doesNotMatch(query, /wt_1:/);
});

test('enrichWorktrees classifies states accurately and avoids prefix false positives on agents', () => {
  const shaOld = 'a'.repeat(40);
  const shaNew = 'b'.repeat(40);
  const worktrees = [
    {
      repo: 'acme-api',
      ghRepo: 'acme-api',
      path: '/ws/acme-api-wt/o2-c1',
      shortPath: 'acme-api-wt/o2-c1',
      branch: 'feat/o2-c1',
      missingOnDisk: false,
      headOid: shaOld,
      dirtyCount: 0,
      dirtyAreas: [],
      lastTs: 1000,
      aheadMain: 2,
      inOriginMain: false,
    },
    {
      repo: 'acme-api',
      ghRepo: 'acme-api',
      path: '/ws/acme-api-wt/o2-c12',
      shortPath: 'acme-api-wt/o2-c12',
      branch: 'feat/merged-clean',
      missingOnDisk: false,
      headOid: shaOld,
      dirtyCount: 0,
      dirtyAreas: [],
      lastTs: 1000,
      aheadMain: 1,
      inOriginMain: false,
    },
    {
      repo: 'acme-api',
      ghRepo: 'acme-api',
      path: '/ws/acme-api-wt/reused',
      shortPath: 'acme-api-wt/reused',
      branch: 'feat/reused-branch',
      missingOnDisk: false,
      headOid: shaNew,
      dirtyCount: 0,
      dirtyAreas: [],
      lastTs: 1000,
      aheadMain: 1,
      inOriginMain: false,
    },
    {
      repo: 'acme-fe',
      ghRepo: 'acme-fe',
      path: '/ws/acme-fe-wt/closed',
      shortPath: 'acme-fe-wt/closed',
      branch: 'fix/abandoned',
      missingOnDisk: false,
      headOid: shaOld,
      dirtyCount: 0,
      dirtyAreas: [],
      lastTs: 1000,
      aheadMain: 1,
      inOriginMain: false,
    },
    {
      repo: 'acme-fe',
      ghRepo: 'acme-fe',
      path: '/ws/acme-fe-wt/in-main',
      shortPath: 'acme-fe-wt/in-main',
      branch: 'fix/already-merged-main',
      missingOnDisk: false,
      headOid: shaOld,
      dirtyCount: 0,
      dirtyAreas: [],
      lastTs: 1000,
      aheadMain: 0,
      inOriginMain: true,
    },
  ];

  const openPrs = [
    {
      number: 4565,
      title: 'Card 1',
      headRefName: 'feat/o2-c1',
      baseRefName: 'milestone/mcp',
      author: { login: 'ana-acme' },
      repository: { name: 'acme-api' },
      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    },
  ];

  const ghData = {
    repo_0: {
      wt_1: { nodes: [{ number: 1085, state: 'MERGED', baseRefName: 'main', headRefOid: shaOld }] },
      wt_2: { nodes: [{ number: 1001, state: 'MERGED', baseRefName: 'main', headRefOid: shaOld }] },
    },
    repo_1: {
      wt_3: { nodes: [{ number: 999, state: 'CLOSED', baseRefName: 'main', headRefOid: shaOld }] },
    },
  };

  const herdrAgents = [
    { session: 'codex', kind: 'codex', name: 'build-12', status: 'working', paneId: 'w1:p2', cwd: '/ws/acme-api-wt/o2-c12/src' },
    { session: 'codex', kind: 'codex', name: 'reader', status: 'working', paneId: 'w1:p3', cwd: '/ws/acme-fe-wt/in-main' },
  ];

  const enriched = enrichWorktrees(worktrees, { openPrs, ghData, herdrAgents, offline: false });
  assert.equal(enriched[0].state, 'open_pr');
  assert.equal(enriched[0].agents.length, 0);
  assert.equal(enriched[1].state, 'merged_with_agent');
  assert.equal(enriched[1].agents.length, 1);
  assert.equal(enriched[2].state, 'local_only');
  assert.equal(enriched[3].state, 'closed_pr');
  assert.equal(enriched[4].state, 'in_use');

  const withoutAgents = enrichWorktrees(worktrees, { openPrs, ghData, herdrAgents: [], offline: false });
  assert.equal(withoutAgents[1].state, 'orphan_merged');
  assert.equal(withoutAgents[4].state, 'no_commits_ahead');

  const offlineWithoutAgents = enrichWorktrees(worktrees, { openPrs: [], ghData: null, herdrAgents: [], offline: true });
  assert.equal(offlineWithoutAgents[4].state, 'offline');

  const withStatusError = enrichWorktrees(
    [{ ...worktrees[4], statusError: 'bad config', dirtyCount: null }],
    { openPrs: [], ghData: null, herdrAgents: [], offline: true },
  );
  assert.equal(withStatusError[0].state, 'status_error');

  assert.deepEqual(
    filterAgentsForRepo(herdrAgents, ['/ws/acme-fe', '/ws/acme-fe-wt/in-main']).map((a) => a.name),
    ['reader'],
  );

  assert.deepEqual(deriveActiveMilestones(openPrs, enriched), {
    mcp: { prs: ['acme-api#4565'], worktrees: [] },
  });
});

test('formatReport separates viewer PRs, other PRs, bots, decisions, warnings, and omits Herdr when absent', () => {
  const text = formatReport(
    {
      workspace: '/ws',
      viewer: 'bruno-acme',
      githubError: null,
      truncationWarnings: ['PRs abertas (60 de 72)'],
      activeMilestones: { alfa: { prs: ['acme-api#10'], worktrees: [] } },
      cloneWarnings: [{ repo: 'acme-fe', branch: 'feat/oops', dirtyCount: 1, statusError: null }],
      worktrees: [
        {
          repo: 'acme-fe',
          shortPath: 'acme-fe-wt/active',
          branch: 'feat/active',
          dirtyCount: 0,
          dirtyAreas: [],
          lastTs: Date.parse('2026-11-23T20:55:00Z') / 1000,
          state: 'in_use',
          pr: null,
          agents: [{ kind: 'codex', status: 'working', paneId: 'w1:p9' }],
        },
        {
          repo: 'acme-api',
          shortPath: 'acme-api-wt/broken-status',
          branch: 'fix/x',
          dirtyCount: null,
          dirtyAreas: [],
          statusError: 'bad config',
          lastTs: Date.parse('2026-11-23T20:55:00Z') / 1000,
          state: 'status_error',
          pr: null,
          agents: [],
        },
      ],
      openPrs: [
        {
          number: 10,
          title: 'Minha PR',
          isDraft: false,
          updatedAt: '2026-11-23T20:00:00Z',
          headRefName: 'feat/a',
          baseRefName: 'milestone/alfa',
          reviewDecision: 'APPROVED',
          author: { login: 'bruno-acme' },
          repository: { name: 'acme-api' },
          reviewRequests: { nodes: [] },
          commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
        },
        {
          number: 11,
          title: 'PR de outra pessoa',
          isDraft: false,
          updatedAt: '2026-11-23T20:00:00Z',
          headRefName: 'feat/b',
          baseRefName: 'main',
          reviewDecision: null,
          author: { login: 'ana-acme' },
          repository: { name: 'acme-fe' },
          reviewRequests: { nodes: [] },
          commits: { nodes: [] },
        },
        {
          number: 12,
          title: 'Bump deps',
          isDraft: false,
          updatedAt: '2026-11-23T20:00:00Z',
          headRefName: 'dependabot/x',
          baseRefName: 'main',
          reviewDecision: null,
          author: { login: 'dependabot' },
          repository: { name: 'acme-agent' },
          reviewRequests: { nodes: [] },
          commits: { nodes: [] },
        },
      ],
      decisions: [
        {
          number: 50,
          title: 'Decidir regra X',
          updatedAt: '2026-11-23T19:00:00Z',
          repository: { name: 'acme-api' },
        },
      ],
      herdrSessions: [],
      herdrAgents: [],
    },
    { nowSeconds: Date.parse('2026-11-23T21:00:00Z') / 1000 },
  );

  assert.match(text, /\[aviso GitHub\] resultado truncado: PRs abertas \(60 de 72\)/);
  assert.match(text, /## Clones principais fora do padrão/);
  assert.match(text, /## Milestones em voo \(1\)/);
  assert.match(text, /sessão ativa na worktree · agente: codex\(working@w1:p9\)/);
  assert.match(text, /status desconhecido · .+ · \[erro ao ler status git: bad config\]/);
  assert.doesNotMatch(text, /pode remover/);
  assert.match(text, /## Suas PRs abertas \(bruno-acme: 1\)/);
  assert.match(text, /## Outras PRs abertas \(1 humanas\)/);
  assert.match(text, /## PRs de bots: 1 \(acme-agent:1\) — use --all-bots para listar/);
  assert.doesNotMatch(text, /não tocar/);
  assert.doesNotMatch(text, /vCPUs/);
  assert.doesNotMatch(text, /## Agentes no Herdr/);
  assert.match(text, /## Aguardando decisão \(label: decisão · 1\)/);
});

test('CLI runs end-to-end against real git worktrees, honors untracked files and surfaces git status errors', () => {
  const linkDir = mkdtempSync(path.join(tmpdir(), 'in-flight-bin-'));
  const baseEnv = {
    ...process.env,
    PATH: path.dirname(process.execPath) + path.delimiter + '/usr/bin:/bin',
    AGENTS_WORKSPACE_CONFIG: fixturePath,
  };
  try {
    const linkPath = path.join(linkDir, 'frentes');
    symlinkSync(scriptPath, linkPath);
    const out = execFileSync(process.execPath, [linkPath, '--offline', '--workspace', tmpWorkspace, '--json'], {
      encoding: 'utf8',
      env: {
        ...baseEnv,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'status.showUntrackedFiles',
        GIT_CONFIG_VALUE_0: 'no',
      },
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.worktrees.length, 2);
    const dirty = parsed.worktrees.find((w) => w.branch === 'feat/dirty');
    const clean = parsed.worktrees.find((w) => w.branch === 'fix/already-main');
    assert.equal(dirty.dirtyCount, 2);
    assert.deepEqual(dirty.dirtyAreas, ['src/modules/deals(2)']);
    assert.equal(dirty.state, 'offline');
    assert.equal(clean.dirtyCount, 0);
    assert.equal(clean.state, 'offline');
    assert.deepEqual(parsed.herdrAgents, []);

    const textOut = execFileSync(process.execPath, [linkPath, '--offline', '--workspace', tmpWorkspace], {
      encoding: 'utf8',
      env: baseEnv,
    });
    assert.match(textOut, /offline \(0 commits\)/);
    assert.doesNotMatch(textOut, /pode remover/);

    const errOut = execFileSync(process.execPath, [linkPath, '--offline', '--workspace', tmpWorkspace], {
      encoding: 'utf8',
      env: {
        ...baseEnv,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'status.showUntrackedFiles',
        GIT_CONFIG_VALUE_0: 'invalid',
      },
    });
    assert.match(errOut, /status desconhecido/);
    assert.match(errOut, /erro ao ler status git/);
    assert.doesNotMatch(errOut, /pode remover/);
  } finally {
    rmSync(linkDir, { recursive: true, force: true });
  }
});

test('enrichWorktrees falls back to branch OPEN PR, requires matching non-null OIDs, and formats unavailable commit counts', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const makeWt = (overrides) => ({
    repo: 'acme-api',
    ghRepo: 'acme-api',
    path: '/ws/acme-api-wt/sample',
    shortPath: 'acme-api-wt/sample',
    branch: 'feat/sample',
    missingOnDisk: false,
    statusError: null,
    headOid: shaA,
    dirtyCount: 0,
    dirtyAreas: [],
    lastTs: 1000,
    aheadMain: 1,
    inOriginMain: false,
    ...overrides,
  });

  const worktrees = [
    makeWt({ shortPath: 'acme-api-wt/open-fallback', branch: 'feat/open-fallback', headOid: shaA }),
    makeWt({ shortPath: 'acme-api-wt/open-mismatch', branch: 'feat/open-mismatch', headOid: shaB }),
    makeWt({ shortPath: 'acme-api-wt/merged-null-head', branch: 'feat/merged-null-head', headOid: null, aheadMain: null }),
    makeWt({ shortPath: 'acme-api-wt/merged-missing-pr-oid', branch: 'feat/merged-missing-pr-oid', headOid: shaA }),
    makeWt({
      shortPath: 'acme-api-wt/merged-in-main-mismatch',
      branch: 'feat/merged-in-main-mismatch',
      headOid: shaB,
      aheadMain: 0,
      inOriginMain: true,
    }),
    makeWt({ shortPath: 'acme-api-wt/closed-null-head', branch: 'feat/closed-null-head', headOid: null, aheadMain: null }),
    makeWt({ shortPath: 'acme-api-wt/fresh-clean', branch: 'feat/fresh-clean', headOid: shaA, aheadMain: 0, inOriginMain: true }),
  ];

  const ghData = {
    repo_0: {
      wt_0: { nodes: [{ number: 510, state: 'OPEN', baseRefName: 'milestone/alfa', headRefOid: shaA }] },
      wt_1: { nodes: [{ number: 511, state: 'OPEN', baseRefName: 'main', headRefOid: shaA }] },
      wt_2: { nodes: [{ number: 512, state: 'MERGED', baseRefName: 'main', headRefOid: shaA }] },
      wt_3: { nodes: [{ number: 513, state: 'MERGED', baseRefName: 'main', headRefOid: null }] },
      wt_4: { nodes: [{ number: 514, state: 'MERGED', baseRefName: 'main', headRefOid: shaA }] },
      wt_5: { nodes: [{ number: 515, state: 'CLOSED', baseRefName: 'main', headRefOid: shaA }] },
    },
  };

  const enriched = enrichWorktrees(worktrees, { openPrs: [], ghData, herdrAgents: [], offline: false });
  assert.equal(enriched[0].state, 'open_pr');
  assert.deepEqual(enriched[0].pr, { number: 510, author: '?', base: 'milestone/alfa', ci: 'CI desconhecido' });
  assert.equal(enriched[1].state, 'local_only');
  assert.equal(enriched[2].state, 'local_only');
  assert.equal(enriched[3].state, 'local_only');
  assert.equal(enriched[4].state, 'no_commits_ahead');
  assert.equal(enriched[5].state, 'local_only');
  assert.equal(enriched[6].state, 'no_commits_ahead');

  const offlineNull = enrichWorktrees([makeWt({ shortPath: 'acme-api-wt/off-null', aheadMain: null })], {
    openPrs: [],
    ghData: null,
    herdrAgents: [],
    offline: true,
  });
  assert.equal(offlineNull[0].state, 'offline');

  const report = formatReport(
    {
      workspace: '/ws',
      viewer: 'ana-acme',
      githubError: null,
      truncationWarnings: [],
      activeMilestones: {},
      cloneWarnings: [],
      worktrees: [...enriched, offlineNull[0]],
      openPrs: [],
      decisions: [],
      herdrSessions: [],
      herdrAgents: [],
    },
    { nowSeconds: 1030 },
  );

  assert.match(report, /open-fallback .* PR #510 -> milestone\/alfa \[CI desconhecido\]/);
  assert.match(report, /merged-null-head .* sem PR \(contagem indisponível\)/);
  assert.match(report, /off-null .* offline \(contagem indisponível\)/);
  assert.match(report, /fresh-clean .* 0 commits à frente de origin\/main/);
  assert.doesNotMatch(report, /pode remover/);
  assert.doesNotMatch(report, /ÓRFÃ/);
});

test('setup.sh installs executable .agents/in-flight.mjs without following symlinks into .agents/local', () => {
  const ws = mkdtempSync(path.join(tmpdir(), 'acme-setup-test-'));
  try {
    for (const dir of fixture.repos) {
      mkdirSync(path.join(ws, dir), { recursive: true });
    }
    for (const dir of ['contract', 'guard', 'workspace', 'skills']) {
      cpSync(path.join(repoRoot, dir), path.join(ws, 'org-github', dir), { recursive: true });
    }
    copyFileSync(fixturePath, path.join(ws, 'org-github', 'workspace', 'workspace.json'));
    mkdirSync(path.join(ws, '.agents', 'local'), { recursive: true });
    writeFileSync(path.join(ws, 'AGENTS.local.md'), 'CUSTOM LOCAL CONTENT\n');
    const localRadar = path.join(ws, '.agents', 'local', 'frentes');
    writeFileSync(localRadar, 'CUSTOM LOCAL RADAR\n');
    chmodSync(localRadar, 0o644);
    symlinkSync(path.join('local', 'frentes'), path.join(ws, '.agents', 'in-flight.mjs'));

    mkdirSync(path.join(ws, '.agents', 'skills'), { recursive: true });
    mkdirSync(path.join(ws, '.claude', 'skills'), { recursive: true });
    symlinkSync('../../org-github/skills/interface/better-ui', path.join(ws, '.agents', 'skills', 'better-ui'));
    symlinkSync('../../org-github/skills/interface/better-ui', path.join(ws, '.claude', 'skills', 'better-ui'));

    const claudeSettings = path.join(ws, '.claude', 'settings.json');
    writeFileSync(claudeSettings, JSON.stringify({ model: 'opus', env: { KEEP_ME: 'x' } }));

    execFileSync('bash', [path.join(ws, 'org-github', 'workspace', 'setup.sh')], { encoding: 'utf8' });

    const settingsAfter = JSON.parse(readFileSync(claudeSettings, 'utf8'));
    assert.equal(settingsAfter.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '1');
    assert.equal(settingsAfter.env.KEEP_ME, 'x');
    assert.equal(settingsAfter.model, 'opus');

    const installed = path.join(ws, '.agents', 'in-flight.mjs');
    accessSync(installed, fsConstants.X_OK);
    assert.equal(lstatSync(installed).isSymbolicLink(), false);
    assert.equal(readFileSync(path.join(ws, 'AGENTS.local.md'), 'utf8'), 'CUSTOM LOCAL CONTENT\n');
    assert.equal(readFileSync(localRadar, 'utf8'), 'CUSTOM LOCAL RADAR\n');
    assert.equal(statSync(localRadar).mode & 0o777, 0o644);
    assert.match(readFileSync(path.join(ws, 'AGENTS.md'), 'utf8'), /node \.agents\/in-flight\.mjs/);
    assert.throws(() => lstatSync(path.join(ws, '.agents', 'skills', 'better-ui')));
    assert.throws(() => lstatSync(path.join(ws, '.claude', 'skills', 'better-ui')));
    assert.equal(lstatSync(path.join(ws, '.agents', 'skills', 'conventions')).isSymbolicLink(), true);
    assert.equal(lstatSync(path.join(ws, '.claude', 'skills', 'conventions')).isSymbolicLink(), true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('reviewLabel recognizes Claude and independent review comments and ignores failed review notices', () => {
  assert.equal(reviewLabel({ reviewDecision: null, reviewRequests: { nodes: [] }, comments: { nodes: [] } }), 'sem review');
  assert.equal(
    reviewLabel({
      reviewDecision: null,
      reviewRequests: { nodes: [] },
      comments: { nodes: [{ author: { login: 'claude' }, body: '**Nenhum achado.** Li o commit `abc`.' }] },
    }),
    'revisado (claude)',
  );
  assert.equal(
    reviewLabel({
      reviewDecision: null,
      reviewRequests: { nodes: [{ requestedReviewer: { login: 'bruno-acme' } }] },
      comments: { nodes: [{ author: { login: 'claude' }, body: 'Li o commit `abc`. 0 bloqueiam.' }] },
    }),
    'revisado (claude) | review: @bruno-acme',
  );
  assert.equal(
    reviewLabel({
      reviewDecision: null,
      reviewRequests: { nodes: [] },
      comments: { nodes: [{ author: { login: 'ana-acme' }, body: 'Revisão independente (agente fresco): Nenhum achado.' }] },
    }),
    'revisado',
  );
  assert.equal(
    reviewLabel({
      reviewDecision: null,
      reviewRequests: { nodes: [] },
      comments: {
        nodes: [{ author: { login: 'github-actions' }, body: '**Revisão do Claude não publicada.** Falhou.' }],
      },
    }),
    'sem review',
  );
  assert.equal(
    reviewLabel({
      reviewDecision: null,
      reviewRequests: { nodes: [] },
      comments: {
        nodes: [{ author: { login: 'ana-acme' }, body: 'Subi um ajuste pequeno, pode olhar?' }],
      },
    }),
    'sem review',
  );
  assert.equal(
    reviewLabel({
      reviewDecision: 'CHANGES_REQUESTED',
      reviewRequests: { nodes: [] },
      comments: { nodes: [{ author: { login: 'claude' }, body: 'Li o commit `abc`.' }] },
    }),
    'alterações pedidas',
  );
  assert.equal(
    reviewLabel({
      reviewDecision: 'APPROVED',
      reviewRequests: { nodes: [] },
      comments: { nodes: [{ author: { login: 'claude' }, body: 'Li o commit `abc`.' }] },
    }),
    'aprovado',
  );
});

test('the CLI refuses to run without the org config', () => {
  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, '--offline', '--workspace', tmpWorkspace], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, AGENTS_WORKSPACE_CONFIG: '/nonexistent/workspace.json' },
    }),
    (error) => error.status === 2 && /falta a configuração da org/.test(error.stderr),
  );
});
