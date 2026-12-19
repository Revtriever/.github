import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const fixturePath = join(import.meta.dirname, '..', 'test', 'fixtures', 'workspace.example.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

test('setup preserves local settings and repo instructions across installs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'acme-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name) => join(root, name);
  const read = (name) => readFileSync(path(name), 'utf8');
  for (const dir of ['contract', 'guard', 'workspace', 'skills']) {
    cpSync(join(import.meta.dirname, '..', dir), path('org-github/' + dir), { recursive: true });
  }
  copyFileSync(fixturePath, path('org-github/workspace/workspace.json'));
  for (const name of [...fixture.repos, '.claude']) {
    mkdirSync(path(name));
  }
  writeFileSync(path('AGENTS.local.md'), 'local');
  writeFileSync(path('.claude/settings.json'), JSON.stringify({ env: { KEEP: '1' } }));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8' });
  const context = (dir) => run(process.execPath, '.agents/repo-context.mjs', dir);
  for (let i = 0; i < 2; i++) run('bash', 'org-github/workspace/setup.sh');
  assert.equal(read('CLAUDE.local.md'), 'local');
  assert.equal(read('CLAUDE.md'), read('AGENTS.md'));
  assert.equal(read('AGENTS.md').split('<!-- contract:start').length, 2);
  assert.equal(JSON.parse(read('.claude/settings.json')).env.KEEP, '1');
  for (const file of ['.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json']) {
    assert.equal(read(file).split('guard.mjs').length, 2);
  }
  assert.deepEqual(JSON.parse(read('.agents/workspace.json')), fixture);
  assert.deepEqual(Object.keys(JSON.parse(read('.agents/hooks.json'))), [fixture.hookKey]);
  assert.ok(read('AGENTS.md').startsWith(`# ${fixture.product}\n\n<!-- contract:start`));
  assert.equal(read('AGENTS.md').split(/^# /m).length, 2);
  for (const name of readdirSync(path('org-github/skills/shared'))) {
    for (const client of ['.agents', '.claude']) {
      assert.ok(read(client + '/skills/' + name + '/SKILL.md').length, client + ' ' + name);
    }
  }

  const local = '# API\n\nRun the API test.\n';
  writeFileSync(path('acme-api/AGENTS.md'), local);
  run('bash', 'org-github/contract/inject.sh', 'acme-api/AGENTS.md');
  assert.equal(context('acme-api').trim().replace(/\n+/g, '\n'), '# API\nRun the API test.');
  const changed = read('acme-api/AGENTS.md').replace('<!-- contract:end', 'Updated rule\n<!-- contract:end');
  writeFileSync(path('acme-api/AGENTS.md'), changed);
  assert.equal(context('acme-api'), changed);
  writeFileSync(path('acme-cli/README.md'), local);
  assert.equal(context('acme-cli'), local);
});

test('setup refuses to run without a valid org config', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'acme-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['contract', 'guard', 'workspace', 'skills']) {
    cpSync(join(import.meta.dirname, '..', dir), join(root, 'org-github', dir), { recursive: true });
  }
  const config = join(root, 'org-github', 'workspace', 'workspace.json');
  const setup = () => execFileSync('bash', ['org-github/workspace/setup.sh'], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  for (const broken of [{ ...fixture, repos: ['../escape'] }, { ...fixture, repos: ['..'] }, { ...fixture, org: '' }, { ...fixture, hookKey: undefined }]) {
    writeFileSync(config, JSON.stringify(broken));
    assert.throws(setup, /workspace\.json precisa/);
  }
  rmSync(config);
  assert.throws(setup, /falta workspace\/workspace\.json/);
});
