import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'skills/backend/verify/scripts/verify.mjs');
const DB_TYPES = 'src/core/database/generated/database.types.ts';

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function makeRepo(baseFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revtriever-verify-backend-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFiles(dir, baseFiles);
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', 'feat/test');
  return dir;
}

function runVerify(dir, args = ['--json']) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
    return { status: 0, stdout };
  } catch (err) {
    return { status: err.status, stdout: err.stdout };
  }
}

function withRepo(baseFiles, fn) {
  const dir = makeRepo(baseFiles);
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const rules = (stdout) => JSON.parse(stdout).failures.map((f) => f.rule);

describe('backend verify.mjs (revtriever-api)', () => {
  it('passes a clean repo and prints the human report', () => {
    withRepo({ 'src/modules/dunning/dunning.domain.ts': 'export const a = 1;\n' }, (dir) => {
      writeFiles(dir, { 'src/modules/dunning/dunning.domain.ts': 'export const a = 2;\n' });
      const { status, stdout } = runVerify(dir, []);
      assert.equal(status, 0);
      assert.match(stdout, /mechanical checks: ok/);
      assert.match(stdout, /not checked here:/);
      assert.match(stdout, /real seam/);
    });
  });

  it('fails when a migration already on the base is edited', () => {
    withRepo({ 'migrations/20260101000000_create-charges.ts': 'export async function up() {}\n' }, (dir) => {
      writeFiles(dir, { 'migrations/20260101000000_create-charges.ts': 'export async function up() { return 1; }\n' });
      const { status, stdout } = runVerify(dir);
      assert.equal(status, 1);
      assert.deepEqual(rules(stdout), ['applied migrations are immutable']);
    });
  });

  it('fails when an applied migration is deleted', () => {
    withRepo({ 'migrations/20260101000000_create-charges.ts': 'export async function up() {}\n' }, (dir) => {
      fs.rmSync(path.join(dir, 'migrations/20260101000000_create-charges.ts'));
      const { status, stdout } = runVerify(dir);
      assert.equal(status, 1);
      assert.ok(rules(stdout).includes('applied migrations are immutable'));
    });
  });

  it('fails on a hand edit under .claude/skills/', () => {
    withRepo({ 'README.md': 'ok\n' }, (dir) => {
      writeFiles(dir, { '.claude/skills/verify/SKILL.md': 'tampered\n' });
      const { status, stdout } = runVerify(dir);
      assert.equal(status, 1);
      assert.deepEqual(rules(stdout), ['no direct edits to .claude/skills/']);
    });
  });

  it('fails when a new schema migration comes without regenerated DB types', () => {
    withRepo({ [DB_TYPES]: 'export interface DB {}\n' }, (dir) => {
      writeFiles(dir, {
        'migrations/20261201120000_add-note-to-charges.ts':
          "export async function up(db) { await db.schema.alterTable('DunningCharges').addColumn('note', 'text').execute(); }\n",
      });
      const { status, stdout } = runVerify(dir);
      assert.equal(status, 1);
      assert.deepEqual(rules(stdout), ['generated DB types out of date']);
      assert.ok(JSON.parse(stdout).notChecked.some((n) => n.includes('check:migrations')));
    });
  });

  it('passes a new schema migration committed with regenerated DB types', () => {
    withRepo({ [DB_TYPES]: 'export interface DB {}\n' }, (dir) => {
      writeFiles(dir, {
        'migrations/20261201120000_create-notes.ts': "export async function up(db) { await db.schema.createTable('Notes').execute(); }\n",
        [DB_TYPES]: 'export interface DB { Notes: unknown }\n',
      });
      assert.equal(runVerify(dir).status, 0);
    });
  });

  it('passes an index-only migration without regenerated types', () => {
    withRepo({ [DB_TYPES]: 'export interface DB {}\n' }, (dir) => {
      writeFiles(dir, {
        'migrations/20261201120000_add-index-to-charges.ts':
          "export async function up(db) { await db.schema.createIndex('charges_company_idx').on('DunningCharges').column('companyId').execute(); }\n",
      });
      assert.equal(runVerify(dir).status, 0);
    });
  });

  it('passes a native enum change committed with regenerated types and fails without them', () => {
    withRepo({ [DB_TYPES]: 'export interface DB {}\n' }, (dir) => {
      writeFiles(dir, {
        'migrations/20261201120000_add-paused-step-status.ts':
          "export async function up(db) { await sql`ALTER TYPE \"DunningStepStatus\" ADD VALUE IF NOT EXISTS 'paused'`.execute(db); }\n",
      });
      assert.deepEqual(rules(runVerify(dir).stdout), ['generated DB types out of date']);
      writeFiles(dir, { [DB_TYPES]: 'export interface DB { x: 1 }\n' });
      assert.equal(runVerify(dir).status, 0);
    });
  });

  it('lists both boot specs, package build and model cases among what it does not check', () => {
    withRepo({ 'README.md': 'ok\n' }, (dir) => {
      writeFiles(dir, {
        'src/main-engine.ts': 'export {};\n',
        'packages/gateways/src/index.ts': 'export {};\n',
        'src/modules/copilot/services/copilot-prompt.ts': 'export const p = "";\n',
      });
      const { status, stdout } = runVerify(dir);
      assert.equal(status, 0);
      const notChecked = JSON.parse(stdout).notChecked;
      assert.ok(notChecked.some((n) => n.includes('engine-app-boot.int-spec.ts')));
      assert.ok(notChecked.some((n) => n.includes('build:packages')));
      assert.ok(notChecked.some((n) => n.includes('before/after cases')));
    });
  });
});
