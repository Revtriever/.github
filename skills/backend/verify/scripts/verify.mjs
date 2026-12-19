#!/usr/bin/env node
// Objective mechanical checks for revtriever-api that ESLint and check:migrations do not own.
// Dependency-free: runs without npm install.
//
// It does not judge risk by folder or line count: semantic risk belongs to the author and the reviewer
// reading the diff. It only fails on binary facts and lists what it leaves to them.
//
// Usage: node .claude/skills/verify/scripts/verify.mjs [--base <commit>] [--json]

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const root = process.cwd();
const GENERATED_DB_TYPES = 'src/core/database/generated/database.types.ts';
const SCHEMA_CHANGE =
  /\b(createTable|dropTable|renameTo|addColumn|dropColumn|alterColumn|renameColumn|createType|dropType)\b|\b(CREATE|DROP)\s+TABLE\b|\b(ADD|DROP|ALTER|RENAME)\s+COLUMN\b|\b(CREATE|ALTER|DROP)\s+TYPE\b/i;

function git(args, { allowFail = false } = {}) {
  const res = spawnSync('git', args, { encoding: 'utf8', cwd: root });
  if (res.error || res.status !== 0) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} failed: ${res.error?.message || res.stderr.trim() || `exit ${res.status}`}`);
  }
  return res.stdout.trim();
}

function resolveBase(explicitBase) {
  if (explicitBase !== undefined) {
    if (!explicitBase) throw new Error('--base must name a commit.');
    return git(['rev-parse', '--verify', '--end-of-options', `${explicitBase}^{commit}`]);
  }
  return git(['merge-base', 'HEAD', 'origin/main'], { allowFail: true }) ?? git(['merge-base', 'HEAD', 'main']);
}

function namesFrom(argsList) {
  const names = new Set();
  for (const args of argsList) {
    for (const line of git(args).split('\n')) {
      if (line) names.add(line);
    }
  }
  return [...names].sort();
}

function changedNames(base) {
  return namesFrom([
    ['diff', '--name-only', base, 'HEAD', '--'],
    ['diff', '--name-only', 'HEAD'],
    ['ls-files', '--others', '--exclude-standard'],
  ]);
}

function existsInBase(base, file) {
  return git(['cat-file', '-e', `${base}:${file}`], { allowFail: true }) !== null;
}

function readWorkingFile(file) {
  try {
    return readFileSync(path.join(root, file), 'utf8');
  } catch {
    return '';
  }
}

function evaluate(base, names) {
  const failures = [];
  const notChecked = [];

  const skillEdits = names.filter((f) => f.startsWith('.claude/skills/'));
  if (skillEdits.length) {
    failures.push({
      rule: 'no direct edits to .claude/skills/',
      why: 'skills are synced from Revtriever/.github and a local edit is overwritten on the next sync; change them there',
      files: skillEdits,
    });
  }

  const migrationFiles = names.filter((f) => /^migrations\/[^/]+\.ts$/.test(f));
  const editedApplied = migrationFiles.filter((f) => existsInBase(base, f));
  if (editedApplied.length) {
    failures.push({
      rule: 'applied migrations are immutable',
      why: 'Kysely records applied migrations by file name and never re-runs an edited or deleted one; add a new migration instead',
      files: editedApplied,
    });
  }

  const newMigrations = migrationFiles.filter((f) => !existsInBase(base, f));
  const schemaMigrations = newMigrations.filter((f) => SCHEMA_CHANGE.test(readWorkingFile(f)));
  if (schemaMigrations.length && !names.includes(GENERATED_DB_TYPES)) {
    failures.push({
      rule: 'generated DB types out of date',
      why: `a new migration changes tables or columns but ${GENERATED_DB_TYPES} is unchanged; run npm run migrate:latest && npm run codegen and commit both (the main CI fails on this drift)`,
      files: schemaMigrations,
    });
  }

  if (names.some((f) => f.startsWith('packages/'))) {
    notChecked.push('npm run build:packages before a bare npx vitest (src/ reads the packages dist/; the npm test scripts build it first)');
  }
  if (names.some((f) => f.endsWith('.module.ts') || /^src\/main(-engine)?\.ts$/.test(f))) {
    notChecked.push('Nest wiring: npm run test:int -- test/integration/app-bootstrap.int-spec.ts test/integration/app-module-boot.int-spec.ts test/integration/engine-app-boot.int-spec.ts');
  }
  if (migrationFiles.length) {
    notChecked.push('npm run check:migrations, npm run migrate:latest && npm run codegen, and expand-before-contract review');
  }
  if (names.some((f) => /^src\/core\/llm\/|prompt/i.test(f))) {
    notChecked.push('representative before/after cases on the real model (LLM_DRIVER=bedrock or claude-code locally, docs/llm.md), healthy cases included; there is no eval harness here');
  }
  if (names.some((f) => f.startsWith('infra/') || f.startsWith('.github/workflows/'))) {
    notChecked.push('npx cdk diff with the repository variables exported (infra skill) and the deploy workflow on the next main run');
  }
  if (names.some((f) => f.startsWith('src/modules/') || f.startsWith('src/core/'))) {
    notChecked.push('real seam: the HTTP route, queue redelivery, npm run tick or the seed/probe/e2e scripts on the local stack, as the change warrants');
  }
  notChecked.push('npm run format:check, npm run lint, npm run typecheck and the affected specs (npm test -- <spec>, npm run test:int -- <spec>)');

  return { repo: 'revtriever-api', base: base.slice(0, 9), changedFiles: names.length, failures, notChecked };
}

try {
  const { values } = parseArgs({
    options: { base: { type: 'string' }, json: { type: 'boolean', default: false } },
    allowPositionals: false,
  });
  const base = resolveBase(values.base);
  const report = evaluate(base, changedNames(base));

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`verify [revtriever-api] base ${report.base} · ${report.changedFiles} changed file(s)`);
    if (report.failures.length) {
      for (const f of report.failures) {
        console.log(`  FAIL ${f.rule} — ${f.why}`);
        for (const file of f.files) console.log(`       ${file}`);
      }
    } else {
      console.log('  mechanical checks: ok');
    }
    console.log('not checked here:');
    for (const item of report.notChecked) console.log(`  · ${item}`);
  }
  process.exit(report.failures.length ? 1 : 0);
} catch (err) {
  console.error(`verify: ${err.message}`);
  process.exit(2);
}
