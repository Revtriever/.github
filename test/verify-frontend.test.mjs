import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'skills/frontend/verify/scripts/verify.mjs');

function routeTree(modules) {
  return modules.map((m, i) => `import { Route as R${i} } from './routes/${m}'\n`).join('');
}

const BASE_FILES = {
  'src/routes/__root.tsx': 'export const Route = 0;\n',
  'src/routes/login.tsx': 'export const Route = 1;\n',
  'src/routes/admin.login.tsx': 'export const Route = 2;\n',
  'src/routes/-specs/login.spec.tsx': 'export const s = 1;\n',
  'src/routeTree.gen.ts': routeTree(['__root', 'login', 'admin.login']),
};

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-frontend-test-'));
  const run = (args) => execFileSync('git', args, { cwd: dir });
  run(['init', '-q', '-b', 'main']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test']);
  writeFiles(dir, BASE_FILES);
  run(['add', '-A']);
  run(['commit', '-q', '-m', 'init']);
  run(['checkout', '-q', '-b', 'feat/test']);
  return dir;
}

function runVerify(dir) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, '--json'], { cwd: dir, encoding: 'utf8' });
    return { status: 0, report: JSON.parse(stdout) };
  } catch (err) {
    return { status: err.status, report: JSON.parse(err.stdout) };
  }
}

function withRepo(fn) {
  const dir = makeRepo();
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function hasFailure(report, rule) {
  return report.failures.some((f) => f.rule === rule);
}

describe('frontend verify.mjs', () => {
  it('passes a normal component edit and still lists what it did not check', () => {
    withRepo((dir) => {
      writeFiles(dir, { 'src/features/billing/components/card.tsx': 'export const x = 1;\n' });
      const { status, report } = runVerify(dir);
      assert.equal(status, 0);
      assert.equal(report.failures.length, 0);
      assert.ok(report.notChecked.some((n) => n.includes('real browser check')));
      assert.ok(report.notChecked.some((n) => n.includes('npm run typecheck')));
    });
  });

  it('prints mechanical checks: ok and not checked here: in text mode', () => {
    withRepo((dir) => {
      const out = execFileSync(process.execPath, [SCRIPT], { cwd: dir, encoding: 'utf8' });
      assert.match(out, /mechanical checks: ok/);
      assert.match(out, /not checked here:/);
    });
  });

  it('fails on direct edits to .claude/skills/', () => {
    withRepo((dir) => {
      writeFiles(dir, { '.claude/skills/verify/SKILL.md': 'tampered\n' });
      const { status, report } = runVerify(dir);
      assert.equal(status, 1);
      assert.ok(hasFailure(report, 'no direct edits to .claude/skills/'));
    });
  });

  it('fails when a route is added without regenerating routeTree.gen.ts', () => {
    withRepo((dir) => {
      writeFiles(dir, { 'src/routes/_authenticated/billing.tsx': 'export const Route = 3;\n' });
      const { status, report } = runVerify(dir);
      assert.equal(status, 1);
      assert.ok(hasFailure(report, 'routeTree.gen.ts out of sync'));
    });
  });

  it('fails when the route tree was regenerated on the tenant target and lost the admin routes', () => {
    withRepo((dir) => {
      writeFiles(dir, { 'src/routeTree.gen.ts': routeTree(['__root', 'login']) });
      const { status, report } = runVerify(dir);
      assert.equal(status, 1);
      const failure = report.failures.find((f) => f.rule === 'routeTree.gen.ts out of sync');
      assert.ok(failure.files.some((f) => f.includes('admin.login')));
      assert.ok(report.notChecked.some((n) => n.includes('VITE_APP_TARGET=tenant')));
    });
  });

  it('fails when the route tree imports a route file that was deleted', () => {
    withRepo((dir) => {
      fs.rmSync(path.join(dir, 'src/routes/login.tsx'));
      const { status, report } = runVerify(dir);
      assert.equal(status, 1);
      assert.ok(hasFailure(report, 'routeTree.gen.ts out of sync'));
    });
  });

  it('passes a new route committed with its regenerated tree and ignores dash-prefixed files', () => {
    withRepo((dir) => {
      writeFiles(dir, {
        'src/routes/_authenticated/billing.tsx': 'export const Route = 3;\n',
        'src/routes/-specs/billing.spec.tsx': 'export const s = 2;\n',
        'src/routeTree.gen.ts': routeTree(['__root', 'login', 'admin.login', '_authenticated/billing']),
      });
      const { status, report } = runVerify(dir);
      assert.equal(status, 0, JSON.stringify(report.failures));
    });
  });

  it('fails when a spec is named .test and would never run', () => {
    withRepo((dir) => {
      writeFiles(dir, { 'src/features/billing/components/card.test.tsx': 'export const t = 1;\n' });
      const { status, report } = runVerify(dir);
      assert.equal(status, 1);
      assert.ok(hasFailure(report, 'spec files must end in .spec.ts(x)'));
    });
  });

  it('passes a .spec file and reminds to compare schema.d.ts when a data hook changes', () => {
    withRepo((dir) => {
      writeFiles(dir, {
        'src/features/billing/components/card.spec.tsx': 'export const t = 1;\n',
        'src/features/billing/api/use-plan.query.ts': 'export const q = 1;\n',
      });
      const { status, report } = runVerify(dir);
      assert.equal(status, 0);
      assert.ok(report.notChecked.some((n) => n.includes('npm run api:types')));
    });
  });
});
