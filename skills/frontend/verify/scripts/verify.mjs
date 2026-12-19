#!/usr/bin/env node
// Objective mechanical checks for revtriever-fe that ESLint and the specs do not own.
// Dependency-free: runs without npm install.
//
// It does not judge risk by folder or size: what a change can break is for the
// author and the reviewer to read in the diff.
//
// Usage: node .claude/skills/verify/scripts/verify.mjs [--base <commit>] [--json]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const root = process.cwd();
const REPO = 'revtriever-fe';
const ROUTES_DIR = 'src/routes';
const ROUTE_TREE = 'src/routeTree.gen.ts';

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
  return git(['merge-base', 'HEAD', 'origin/main'], { allowFail: true })
    ?? git(['merge-base', 'HEAD', 'main']);
}

function collect(argSets) {
  const names = new Set();
  for (const args of argSets) {
    for (const line of git(args).split('\n')) {
      if (line) names.add(line);
    }
  }
  return [...names].sort();
}

function changedNames(base) {
  return collect([
    ['diff', '--name-only', base, 'HEAD', '--'],
    ['diff', '--name-only', 'HEAD'],
    ['ls-files', '--others', '--exclude-standard'],
  ]);
}

function addedNames(base) {
  return collect([
    ['diff', '--name-only', '--diff-filter=AR', base, 'HEAD', '--'],
    ['diff', '--name-only', '--diff-filter=AR', 'HEAD'],
    ['ls-files', '--others', '--exclude-standard'],
  ]);
}

function routeModules(dir, prefix = '') {
  const full = path.join(root, dir);
  if (!fs.existsSync(full)) return [];
  const modules = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (entry.name.startsWith('-')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      modules.push(...routeModules(path.join(dir, entry.name), rel));
      continue;
    }
    if (/\.tsx?$/.test(entry.name) && !/\.spec(-d)?\.tsx?$/.test(entry.name)) {
      modules.push(rel.replace(/\.tsx?$/, ''));
    }
  }
  return modules;
}

function routeTreeDrift() {
  const treePath = path.join(root, ROUTE_TREE);
  const files = routeModules(ROUTES_DIR);
  if (!fs.existsSync(treePath)) return files.length ? [`${ROUTE_TREE} (missing)`] : [];
  const tree = fs.readFileSync(treePath, 'utf8');
  const imported = new Set([...tree.matchAll(/from '\.\/routes\/([^']+)'/g)].map((m) => m[1]));
  const onDisk = new Set(files);
  const drift = [];
  for (const file of files) {
    if (!imported.has(file)) drift.push(`${ROUTES_DIR}/${file} (not in ${ROUTE_TREE})`);
  }
  for (const module of imported) {
    if (!onDisk.has(module)) drift.push(`${ROUTE_TREE} imports ./routes/${module}, which does not exist`);
  }
  return drift.sort();
}

function evaluate(base, names, added) {
  const failures = [];
  const notChecked = [];

  const skillEdits = names.filter((f) => f.startsWith('.claude/skills/'));
  if (skillEdits.length) {
    failures.push({
      rule: 'no direct edits to .claude/skills/',
      why: 'skills are synced from the org .github repo; a local edit is overwritten on the next sync, so change the skill there',
      files: skillEdits,
    });
  }

  const drift = routeTreeDrift();
  if (drift.length) {
    failures.push({
      rule: 'routeTree.gen.ts out of sync',
      why: `TanStack Router reads the committed ${ROUTE_TREE}; regenerate it with npm run dev or npm run build on the default target (VITE_APP_TARGET=tenant drops the admin routes from it)`,
      files: drift,
    });
  }

  const testFiles = added.filter((f) => f.startsWith('src/') && /\.test\.tsx?$/.test(f));
  if (testFiles.length) {
    failures.push({
      rule: 'spec files must end in .spec.ts(x)',
      why: 'vitest.config.ts collects only src/**/*.spec.{ts,tsx}, so a .test file never runs and passes silently',
      files: testFiles,
    });
  }

  if (names.some((f) => /^src\/(features|routes|app|shared\/ui)\//.test(f) || f === 'src/index.css')) {
    notChecked.push('real browser check with npm run dev (npm run dev:admin for admin screens) against a local revtriever-api: the changed flow with its loading, empty and error states, light and dark themes');
  }
  if (names.includes('src/shared/lib/api/schema.d.ts') || names.some((f) => /^src\/features\/[^/]+\/api\//.test(f))) {
    notChecked.push('src/shared/lib/api/schema.d.ts matches the API branch this change pairs with (npm run api:types against that API running locally)');
  }
  if (names.some((f) => (/admin/.test(f) && f.startsWith('src/')) || f === ROUTE_TREE || f === 'vite.config.ts')) {
    notChecked.push('npm run build with VITE_APP_TARGET=tenant and with VITE_APP_TARGET=admin, without committing the route tree those builds rewrite');
  }
  notChecked.push('eslint, prettier --check and affected vitest specs on the touched files, npm run typecheck, and npm run ci:local before the PR');

  return { repo: REPO, base: base.slice(0, 9), changedFiles: names.length, failures, notChecked };
}

try {
  const { values } = parseArgs({
    options: { base: { type: 'string' }, json: { type: 'boolean', default: false } },
    allowPositionals: false,
  });
  const base = resolveBase(values.base);
  const report = evaluate(base, changedNames(base), addedNames(base));

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`verify [${REPO}] base ${report.base} · ${report.changedFiles} changed file(s)`);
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
