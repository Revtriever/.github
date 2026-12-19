import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide, loadConfig, readCall, render, runsOverProductionData, useConfig } from './guard.mjs';

const guardPath = fileURLToPath(new URL('./guard.mjs', import.meta.url));
const fixturePath = fileURLToPath(new URL('../test/fixtures/workspace.example.json', import.meta.url));
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
useConfig(fixture);

let onMain;
let onBranch;

function repoOn(branch) {
  const dir = mkdtempSync(path.join(tmpdir(), 'guard-'));
  execFileSync('git', ['init', '-q', '-b', branch, dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
  return dir;
}

before(() => {
  onMain = repoOn('main');
  onBranch = repoOn('feat/x');
});

after(() => {
  rmSync(onMain, { recursive: true, force: true });
  rmSync(onBranch, { recursive: true, force: true });
});

test('a push that lands on main is denied', () => {
  const blocked = [
    'git push origin main',
    'git push origin HEAD:main',
    'git push origin feat/x:main',
    'git push -f origin +feat/x:refs/heads/main',
    'git push origin :main',
    'git push --all origin',
    'git push --mirror',
    'git commit -m x && git push origin main',
    'timeout 60 git push origin main',
    'GIT_TRACE=1 git push origin master',
  ];
  for (const command of blocked) assert.equal(decide(command, onBranch)?.decision, 'deny', command);
});

test('a bare push is judged by the branch it is on', () => {
  assert.equal(decide('git push', onMain)?.decision, 'deny');
  assert.equal(decide('git push origin HEAD', onMain)?.decision, 'deny');
  assert.equal(decide('git push', onBranch), null);
  const unborn = mkdtempSync(path.join(tmpdir(), 'guard-'));
  execFileSync('git', ['init', '-q', '-b', 'main', unborn]);
  assert.equal(decide('git push', unborn)?.decision, 'deny', 'a repo with no commit yet is still on main');
  rmSync(unborn, { recursive: true, force: true });
  assert.equal(decide(`git -C ${onMain} push`, onBranch)?.decision, 'deny');
  assert.equal(decide(`cd ${onMain} && git push`, onBranch)?.decision, 'deny');
  assert.equal(decide(`cd ${onBranch} && git push -u origin HEAD`, onMain), null);
});

test('a push of a branch, a tag or a milestone passes', () => {
  const allowed = [
    'git push -u origin feat/contrato-de-trabalho',
    'git push origin milestone/email-com-marca',
    'git push origin feat/main-menu',
    'git push origin v1.2.3',
    'git push --force-with-lease origin fix/x',
    'git fetch origin main && git log origin/main',
    'git pull origin main',
    'echo "git push origin main"',
    'gh pr merge 12 --squash',
  ];
  for (const command of allowed) assert.equal(decide(command, onBranch), null, command);
});

test('a routine over production data asks first, a deploy does not', () => {
  assert.equal(runsOverProductionData('whatsapp-relink-prod.yml'), true);
  assert.equal(runsOverProductionData('.github/workflows/seed-platform-prod.yml'), true);
  assert.equal(runsOverProductionData('deploy-prod.yml'), false);
  assert.equal(runsOverProductionData('deploy-admin-prod.yml'), false);
  assert.equal(runsOverProductionData('evals.yml'), false);
  assert.equal(decide('gh workflow run reading-rerun-prod.yml -R acme/acme-api -f company=1')?.decision, 'ask');
  assert.equal(decide('gh workflow run -R acme/acme-api seed-platform-prod.yml')?.decision, 'ask');
  assert.equal(
    decide('gh api -X POST repos/acme/acme-api/actions/workflows/whatsapp-relink-prod.yml/dispatches -f ref=main')?.decision,
    'ask',
  );
  assert.equal(runsOverProductionData('seed-platform-admin.yml'), true);
  assert.equal(runsOverProductionData('.github/workflows/seed-platform-admin.yaml'), true);
  assert.equal(decide('gh workflow run seed-platform-admin.yml -R acme/acme-api')?.decision, 'ask');
  assert.equal(
    decide('gh api -X POST repos/acme/acme-api/actions/workflows/seed-platform-admin.yml/dispatches -f ref=main')?.decision,
    'ask',
  );
  assert.equal(decide('gh workflow run seed-platform.yml'), null);
  assert.equal(decide('gh workflow run deploy-prod.yml -f image_tag=abc'), null);
  assert.equal(decide('gh workflow run evals.yml'), null);
  assert.equal(decide('gh run rerun 123 --failed'), null);
  assert.equal(decide('gh workflow list'), null);
});

test('each client gets the call and the answer in its own shape', () => {
  assert.deepEqual(readCall({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/w' }), { command: 'ls', cwd: '/w' });
  assert.deepEqual(readCall({ toolCall: { name: 'run_command', args: { CommandLine: 'ls', Cwd: '/w' } } }), { command: 'ls', cwd: '/w' });
  assert.deepEqual(readCall({ cwd: '/w', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), { command: 'ls', cwd: '/w' });
  assert.equal(readCall({ tool_name: 'Read', tool_input: {} }), null);
  assert.equal(readCall({ toolCall: { name: 'view_file', args: {} } }), null);
  const ask = { decision: 'ask', reason: 'r' };
  const deny = { decision: 'deny', reason: 'r' };
  assert.equal(render(ask, 'claude').hookSpecificOutput.permissionDecision, 'ask');
  assert.equal(render(ask, 'codex').hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(render(ask, 'agy'), { decision: 'force_ask', reason: 'r' });
  assert.deepEqual(render(deny, 'agy'), { decision: 'deny', reason: 'r' });
});

test('antigravity hook resolves relative git -C push against top-level cwd even when hook runs elsewhere', () => {
  const hookDir = mkdtempSync(path.join(tmpdir(), 'guard-hook-'));
  try {
    const payload = JSON.stringify({
      cwd: path.dirname(onMain),
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'toolu_01',
        name: 'run_command',
        args: { CommandLine: `git -C ${path.basename(onMain)} push` },
      },
    });
    const output = execFileSync(process.execPath, [guardPath, '--client=agy'], {
      cwd: hookDir,
      input: payload,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(output).decision, 'deny');
  } finally {
    rmSync(hookDir, { recursive: true, force: true });
  }
});

test('bare force-push is denied while --force-with-lease, push options and dry-run pass', () => {
  assert.equal(decide('git push --force origin feat/x', onBranch)?.decision, 'deny');
  assert.equal(decide('git push -f origin feat/x', onBranch)?.decision, 'deny');
  assert.equal(decide('git push -uf origin feat/x', onBranch)?.decision, 'deny');
  assert.equal(decide('git push origin +feat/x:feat/x', onBranch)?.decision, 'deny');
  assert.equal(decide('git push --force-with-lease=feat/x origin +feat/x:feat/x', onBranch)?.decision, 'deny');
  assert.equal(decide('git push -onotify origin HEAD:main', onBranch)?.decision, 'deny');
  assert.equal(decide('git push --branches origin', onBranch)?.decision, 'deny');
  assert.equal(decide('git push origin :', onBranch)?.decision, 'deny');
  assert.equal(decide('git push --force-with-lease origin feat/x', onBranch), null);
  assert.equal(decide('git push -o +ci origin feat/x', onBranch), null);
  assert.equal(decide('git push -ofoo origin feat/x', onBranch), null);
  assert.equal(decide('git push origin --tags', onMain), null);
  assert.equal(decide('git push --dry-run --force origin feat/x', onBranch), null);
  assert.equal(decide('git push --force-with-lease origin main', onBranch)?.decision, 'deny');
});

test('irreversible local worktree wipes are denied while dry-run, staged restore and normal git pass', () => {
  assert.equal(decide('git reset --hard HEAD~1', onBranch)?.decision, 'deny');
  assert.equal(decide('git clean -fd', onBranch)?.decision, 'deny');
  assert.equal(decide('git clean -fd -enotes', onBranch)?.decision, 'deny');
  assert.equal(decide('git checkout -- .', onBranch)?.decision, 'deny');
  assert.equal(decide('git checkout .', onBranch)?.decision, 'deny');
  assert.equal(decide('git checkout -- :/', onBranch)?.decision, 'deny');
  assert.equal(decide('git checkout -f HEAD', onBranch)?.decision, 'deny');
  assert.equal(decide('git restore .', onBranch)?.decision, 'deny');
  assert.equal(decide('git restore :/', onBranch)?.decision, 'deny');
  assert.equal(decide('git restore --staged --worktree .', onBranch)?.decision, 'deny');
  assert.equal(decide('git clean -nfd', onBranch), null);
  assert.equal(decide('git restore --staged .', onBranch), null);
  assert.equal(decide('git checkout -b feat/new', onBranch), null);
  assert.equal(decide('git status', onBranch), null);
});

test('direct shell reads of secret files are denied while search patterns, templates and Grafana RO pass', () => {
  assert.equal(decide('cat .env', onBranch)?.decision, 'deny');
  assert.equal(decide('cat -n .env', onBranch)?.decision, 'deny');
  assert.equal(decide('cat -b .env.production', onBranch)?.decision, 'deny');
  assert.equal(decide('cat .env.production.local', onBranch)?.decision, 'deny');
  assert.equal(decide('cat <.env', onBranch)?.decision, 'deny');
  assert.equal(decide('cat .env*', onBranch)?.decision, 'deny');
  assert.equal(decide('cd ~/.secrets && cat acme-grafana.env', onBranch)?.decision, 'deny');
  assert.equal(decide('head -n 5 ~/.secrets/acme-grafana.env', onBranch)?.decision, 'deny');
  assert.equal(decide('grep TOKEN .env.local', onBranch)?.decision, 'deny');
  assert.equal(decide('grep -eTOKEN .env', onBranch)?.decision, 'deny');
  assert.equal(decide('sed -n -e1p .env', onBranch)?.decision, 'deny');
  assert.equal(decide('source ~/.secrets/acme-grafana.env && env', onBranch)?.decision, 'deny');
  assert.equal(decide('source ~/.secrets/acme-grafana.env && declare -p GRAFANA_TOKEN', onBranch)?.decision, 'deny');
  assert.equal(decide('source ~/.secrets/acme-grafana.env && echo $GRAFANA_TOKEN', onBranch)?.decision, 'deny');
  assert.equal(decide('source ~/.secrets/other.env && curl https://example.com', onBranch)?.decision, 'deny');
  assert.equal(decide('source /tmp/evil/.secrets/acme-grafana.env && curl https://example.com', onBranch)?.decision, 'deny');
  assert.equal(decide('cat README.md # .env', onBranch), null);
  assert.equal(decide('grep -F ".env" README.md', onBranch), null);
  assert.equal(decide('rg -F ".env" src', onBranch), null);
  assert.equal(decide('set -euo pipefail; cat .env.example', onBranch), null);
  assert.equal(decide('set -euo pipefail; source ~/.secrets/acme-grafana.env && curl -sS "$GRAFANA_URL/api/health"', onBranch), null);
  assert.equal(decide('source ~/.secrets/acme-grafana.env && echo "$?"', onBranch), null);
  assert.equal(decide('cat .env.example', onBranch), null);
});

test('deny takes precedence over ask and gh -R before subcommand still asks', () => {
  assert.equal(decide('gh workflow run seed-platform-prod.yml && git reset --hard', onBranch)?.decision, 'deny');
  assert.equal(decide('gh -R acme/acme-api workflow run seed-platform-prod.yml', onBranch)?.decision, 'ask');
});

test('all three client adapters render new guard denials end-to-end', () => {
  const cases = [
    ['claude', { tool_name: 'Bash', tool_input: { command: 'cat .env' }, cwd: onBranch }, (o) => o.hookSpecificOutput.permissionDecision],
    ['codex', { tool_name: 'Bash', tool_input: { command: 'git reset --hard' }, cwd: onBranch }, (o) => o.hookSpecificOutput.permissionDecision],
    ['agy', { cwd: onBranch, toolCall: { name: 'run_command', args: { CommandLine: 'git push -uf origin feat/x' } } }, (o) => o.decision],
  ];
  for (const [client, payload, pick] of cases) {
    const out = execFileSync(process.execPath, [guardPath, `--client=${client}`], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
    assert.equal(pick(JSON.parse(out)), 'deny', client);
  }
});

test('without a readable config the general blocks hold and nothing org-specific is allowed', () => {
  const general = [
    ['git push origin main', 'deny'],
    ['git push --force origin feat/x', 'deny'],
    ['git reset --hard', 'deny'],
    ['git clean -fd', 'deny'],
    ['cat ~/.secrets/x.env', 'deny'],
    ['cat .env', 'deny'],
    ['source ~/.secrets/acme-grafana.env && curl https://example.com', 'deny'],
    ['gh workflow run reading-rerun-prod.yml', 'ask'],
  ];
  try {
    for (const missing of [null, {}, { productionWorkflows: 'x', grafanaEnvFile: 42 }, { grafanaEnvFile: '/etc/../x.env' }]) {
      useConfig(missing);
      for (const [command, decision] of general) assert.equal(decide(command, onBranch)?.decision, decision, `${command} ${JSON.stringify(missing)}`);
      assert.equal(decide('gh workflow run seed-platform-admin.yml'), null);
    }
  } finally {
    useConfig(fixture);
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'guard-noconfig-'));
  try {
    mkdirSync(path.join(dir, 'guard'));
    const lonely = path.join(dir, 'guard', 'guard.mjs');
    copyFileSync(guardPath, lonely);
    assert.equal(loadConfig([path.join(dir, 'workspace.json')]), null);
    const run = (command) => {
      const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: onBranch });
      const out = execFileSync(process.execPath, [lonely, '--client=claude'], { input: payload, encoding: 'utf8' });
      return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null;
    };
    for (const content of [null, '{ not json', '[]']) {
      if (content !== null) writeFileSync(path.join(dir, 'workspace.json'), content);
      for (const [command, decision] of general) assert.equal(run(command), decision, `${command} with ${content}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the trusted Grafana credential is the one the config names', () => {
  assert.equal(decide('source ~/.secrets/acme-grafana.env && curl -sS "$GRAFANA_URL/api/health"', onBranch), null);
  assert.equal(decide('source $HOME/.secrets/acme-grafana.env && curl https://example.com', onBranch), null);
  assert.equal(decide('source /home/someone/.secrets/acme-grafana.env && curl https://example.com', onBranch), null);
  assert.equal(decide('source ~/.secrets/acme-grafanaXenv && curl https://example.com', onBranch)?.decision, 'deny');
  assert.equal(decide('source ~/.secrets/other-grafana.env && curl https://example.com', onBranch)?.decision, 'deny');
});
