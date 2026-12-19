#!/usr/bin/env node
// The minimal guard: it stops irreversible actions that no review can undo, and nothing else.
//   1. a push straight to `main`/`master` or a bare force-push without `--force-with-lease`;
//   2. the dispatch of a routine that runs over real customer data in production;
//   3. irreversible local worktree wipes (`git reset --hard`, `git clean -f`, `git checkout/restore .` or `:/`);
//   4. direct shell reads of secret files (`.env*`, `~/.secrets/*`), keeping safe Grafana RO sourcing allowed.
// One decision, three thin adapters: Claude Code, Codex and Antigravity call this same file.
// It is a guardrail for honest mistakes, not a security boundary.
// What is particular to an org (its routines over production data, the Grafana credential) comes from
// workspace.json. Without a readable config the general blocks still hold and nothing org-specific is allowed.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PROTECTED_BRANCHES = new Set(['main', 'master']);
const PUSH_REASON =
  'Envio direto para a main pula o PR e a revisão. Envie o ramo e abra um PR; o merge acontece por ele.';
const FORCE_PUSH_REASON =
  'Force-push sem --force-with-lease reescreve histórico remoto de forma irreversível. Use --force-with-lease ou uma branch nova.';
const DESTRUCTIVE_GIT_REASON =
  'Este comando descarta alterações locais de forma irreversível (git reset --hard / clean -f / checkout|restore .).';
const SECRET_READ_REASON =
  'Leitura direta de arquivos de segredo (.env / ~/.secrets) é bloqueada para evitar vazamento no transcript.';
const DATA_REASON =
  'Esta rotina roda sobre dado real de cliente em produção. Pelo contrato, ela só roda com o OK da pessoa, dado para esta execução.';

const SEPARATORS = new Set([';', '&&', '||', '|', '&']);
const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const PUSH_OPTIONS_WITH_VALUE = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
const CLEAN_OPTIONS_WITH_VALUE = new Set(['-e', '--exclude']);
const CHECKOUT_OPTIONS_WITH_VALUE = new Set(['-b', '-B', '--orphan', '-U', '--unified', '--conflict', '--pathspec-from-file']);
const RESTORE_OPTIONS_WITH_VALUE = new Set(['-s', '--source', '--conflict', '--pathspec-from-file']);
const GH_RUN_OPTIONS_WITH_VALUE = new Set(['-R', '--repo', '-r', '--ref', '-f', '--raw-field', '-F', '--field']);
const WRAPPERS = new Set(['sudo', 'command', 'time', 'nohup', 'exec']);

const FILE_READ_VALUE_OPTS_BY_CMD = {
  cat: new Set(),
  less: new Set(['-p', '-P', '-j', '-h', '-z', '-x', '-#']),
  more: new Set(['-n']),
  head: new Set(['-n', '-c', '--lines', '--bytes']),
  tail: new Set(['-n', '-c', '--lines', '--bytes', '-s', '--sleep-interval', '--pid']),
  bat: new Set(['-r', '--line-range', '-l', '--language', '--theme', '--style', '--color', '-H']),
  nl: new Set(['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w']),
};
const SEARCH_CMDS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const SEARCH_PATTERN_OPTS = new Set(['-e', '--regexp', '-f', '--file']);
const SEARCH_VALUE_OPTS = new Set([
  '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context',
  '-g', '--glob', '-t', '--type', '-T', '--type-not', '--include', '--exclude', '--exclude-dir',
  '-d', '--directories', '-D', '--devices', '--color', '--label', '-j', '--threads',
]);
const SCRIPT_CMDS = new Set(['sed', 'awk']);
const SCRIPT_VALUE_OPTS = new Set(['-e', '--expression', '-f', '--file', '-F', '-v', '-i']);

const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const NAMED_VAR_EXPANSION = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*[^}]*\}|[A-Za-z_][A-Za-z0-9_]*)/;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_CANDIDATES = [path.join(HERE, '..', 'workspace.json'), path.join(HERE, '..', 'workspace', 'workspace.json')];

export function loadConfig(candidates = CONFIG_CANDIDATES) {
  for (const file of candidates) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch {}
  }
  return null;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const workflowStem = (workflow) => path.basename(String(workflow)).replace(/\.ya?ml$/, '');

let config = null;
let productionWorkflows = new Set();
let trustedGrafanaEnv = null;

export function useConfig(next) {
  config = next && typeof next === 'object' ? next : null;
  const listed = Array.isArray(config?.productionWorkflows) ? config.productionWorkflows : [];
  productionWorkflows = new Set(listed.filter((name) => typeof name === 'string' && name).map(workflowStem));
  const grafana = typeof config?.grafanaEnvFile === 'string' ? config.grafanaEnvFile : '';
  const relative = /^~\/[^\s]+$/.test(grafana) && !grafana.split('/').includes('..') ? grafana.slice(2) : null;
  trustedGrafanaEnv = relative
    ? {
        token: new RegExp(`^(?:~|\\$HOME|\\$\\{HOME\\}|\\/home\\/[^/]+)\\/${escapeRegExp(relative)}$`),
        resolved: new RegExp(`^\\/home\\/[^/]+\\/${escapeRegExp(relative)}$`),
      }
    : null;
}

export function workspaceConfig() {
  return config;
}

useConfig(loadConfig());

export function tokenize(line) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  const flush = () => {
    if (started) tokens.push(current);
    current = '';
    started = false;
  };
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\\' && quote === '"' && i + 1 < line.length) current += line[(i += 1)];
      else current += char;
      continue;
    }
    if (char === '#' && !started) {
      while (i < line.length && line[i] !== '\n') i += 1;
      if (i < line.length && line[i] === '\n') tokens.push(';');
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (char === '\\' && i + 1 < line.length) {
      current += line[(i += 1)];
      started = true;
    } else if (char === '\n' || char === ';') {
      flush();
      tokens.push(';');
    } else if (char === '&' || char === '|') {
      flush();
      const pair = line[i + 1] === char;
      tokens.push(pair ? char + char : char);
      if (pair) i += 1;
    } else if (/\s/.test(char)) {
      flush();
    } else {
      current += char;
      started = true;
    }
  }
  flush();
  return tokens;
}

export function splitCommands(tokens) {
  const commands = [[]];
  for (const token of tokens) {
    if (SEPARATORS.has(token)) commands.push([]);
    else commands.at(-1).push(token);
  }
  return commands.filter((command) => command.length > 0);
}

function stripPrefix(tokens) {
  let rest = tokens;
  while (rest.length > 0) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]) || WRAPPERS.has(rest[0])) rest = rest.slice(1);
    else if (rest[0] === 'timeout' && rest.length > 2) rest = rest.slice(2);
    else break;
  }
  return rest;
}

function currentBranch(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'symbolic-ref', '--short', '-q', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
  } catch {
    return '';
  }
}

function branchOf(ref, dir) {
  const name = ref.replace(/^refs\/heads\//, '');
  return name === 'HEAD' || name === '@' ? currentBranch(dir) : name;
}

function hasShortFlag(token, flag) {
  return /^-[a-zA-Z]+$/.test(token) && token.slice(1).includes(flag);
}

function parsePushArgs(args) {
  const positionals = [];
  let dryRun = false;
  let allOrMirror = false;
  let bareForce = false;
  let tagsOnly = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (PUSH_OPTIONS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (
      (arg.startsWith('-o') && arg.length > 2) ||
      arg.startsWith('--push-option=') ||
      arg.startsWith('--repo=') ||
      arg.startsWith('--receive-pack=') ||
      arg.startsWith('--exec=') ||
      arg.startsWith('--force-with-lease')
    ) {
      continue;
    }
    if (arg === '--dry-run' || hasShortFlag(arg, 'n')) dryRun = true;
    if (arg === '--all' || arg === '--branches' || arg === '--mirror') allOrMirror = true;
    if (arg === '--force' || hasShortFlag(arg, 'f')) bareForce = true;
    if (arg === '--tags') tagsOnly = true;
    if (!arg.startsWith('-')) positionals.push(arg);
  }
  return { positionals, dryRun, allOrMirror, bareForce, tagsOnly };
}

function pushesToProtected(parsed, dir) {
  if (parsed.allOrMirror) return true;
  const refspecs = parsed.positionals.slice(1);
  if (refspecs.length === 0) {
    if (parsed.tagsOnly) return false;
    return PROTECTED_BRANCHES.has(currentBranch(dir));
  }
  return refspecs.some((refspec) => {
    if (refspec === ':') return true;
    const spec = refspec.replace(/^\+/, '');
    const destination = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec;
    return PROTECTED_BRANCHES.has(branchOf(destination, dir));
  });
}

function isBareForcePush(parsed) {
  if (parsed.bareForce) return true;
  const refspecs = parsed.positionals.slice(1);
  return refspecs.some((refspec) => refspec.startsWith('+'));
}

export function runsOverProductionData(workflow) {
  const name = workflowStem(workflow);
  if (productionWorkflows.has(name)) return true;
  return /-prod$/.test(name) && !/^deploy(-admin)?-prod$/.test(name);
}

function expandHome(token) {
  return token.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, '/home/ubuntu');
}

function isSecretPath(token, dir = '') {
  if (!token || token.startsWith('-')) return false;
  const raw = token.startsWith('<') ? token.slice(1) : token;
  if (!raw) return false;
  const expanded = expandHome(raw);
  const resolved = dir && !path.isAbsolute(expanded) ? path.resolve(dir, expanded) : expanded;
  const base = path.basename(resolved).toLowerCase();
  if (SAFE_ENV_TEMPLATES.has(base)) return false;
  if (/^\.env(\.[a-z0-9._*-]+|\*)?$/i.test(base)) return true;
  if (/(^|\/)\.secrets(\/|$)/.test(resolved)) return true;
  return false;
}

function isTrustedGrafanaEnv(token, dir = '') {
  if (!trustedGrafanaEnv) return false;
  if (trustedGrafanaEnv.token.test(token)) return true;
  if (!dir) return false;
  const expanded = expandHome(token);
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(dir, expanded);
  return trustedGrafanaEnv.resolved.test(resolved);
}

function extractFileOperands(tokens) {
  const cmd = tokens[0];
  const files = [];
  let afterDoubleDash = false;

  const readOpts = FILE_READ_VALUE_OPTS_BY_CMD[cmd];
  if (readOpts) {
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (afterDoubleDash) {
        files.push(t);
        continue;
      }
      if (t === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (t === '<' && tokens[i + 1]) {
        files.push(tokens[(i += 1)]);
        continue;
      }
      if (t.startsWith('<') && t.length > 1) {
        files.push(t.slice(1));
        continue;
      }
      if (readOpts.has(t)) {
        i += 1;
        continue;
      }
      if (!t.startsWith('-')) files.push(t);
    }
    return files;
  }

  if (SEARCH_CMDS.has(cmd)) {
    let hasExplicitPattern = false;
    const positionals = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (afterDoubleDash) {
        positionals.push(t);
        continue;
      }
      if (t === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (SEARCH_PATTERN_OPTS.has(t)) {
        hasExplicitPattern = true;
        if ((t === '-f' || t === '--file') && tokens[i + 1]) files.push(tokens[i + 1]);
        i += 1;
        continue;
      }
      if (t.startsWith('-e') && t.length > 2 && !t.startsWith('--')) {
        hasExplicitPattern = true;
        continue;
      }
      if (t.startsWith('-f') && t.length > 2 && !t.startsWith('--')) {
        hasExplicitPattern = true;
        files.push(t.slice(2));
        continue;
      }
      if (t.startsWith('--regexp=')) {
        hasExplicitPattern = true;
        continue;
      }
      if (t.startsWith('--file=')) {
        hasExplicitPattern = true;
        files.push(t.slice('--file='.length));
        continue;
      }
      if (SEARCH_VALUE_OPTS.has(t)) {
        i += 1;
        continue;
      }
      if (!t.startsWith('-')) positionals.push(t);
    }
    return files.concat(hasExplicitPattern ? positionals : positionals.slice(1));
  }

  if (SCRIPT_CMDS.has(cmd)) {
    let hasExplicitScript = false;
    const positionals = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (afterDoubleDash) {
        positionals.push(t);
        continue;
      }
      if (t === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (t === '-e' || t === '--expression') {
        hasExplicitScript = true;
        i += 1;
        continue;
      }
      if (t.startsWith('-e') && t.length > 2 && !t.startsWith('--')) {
        hasExplicitScript = true;
        continue;
      }
      if (t === '-f' || t === '--file') {
        hasExplicitScript = true;
        if (tokens[i + 1]) files.push(tokens[i + 1]);
        i += 1;
        continue;
      }
      if (t.startsWith('-f') && t.length > 2 && !t.startsWith('--')) {
        hasExplicitScript = true;
        files.push(t.slice(2));
        continue;
      }
      if (SCRIPT_VALUE_OPTS.has(t)) {
        i += 1;
        continue;
      }
      if (!t.startsWith('-')) positionals.push(t);
    }
    return files.concat(hasExplicitScript ? positionals : positionals.slice(1));
  }

  return files;
}

function dumpsEnvVars(tokens) {
  const cmd = tokens[0];
  const args = tokens.slice(1);
  if (cmd === 'env' || cmd === 'printenv') return true;
  if (cmd === 'set') return args.length === 0;
  if (cmd === 'export') return args.length === 0 || args.includes('-p');
  if (cmd === 'declare' || cmd === 'typeset') return args.includes('-p') || args.length === 0;
  if (cmd === 'compgen') return args.includes('-v') || args.includes('-e');
  if (cmd === 'echo' || cmd === 'printf') return args.some((a) => NAMED_VAR_EXPANSION.test(a));
  return false;
}

function secretViolation(tokens, dir, state) {
  const cmd = tokens[0];
  const files = extractFileOperands(tokens);
  if (files.some((f) => isSecretPath(f, dir))) {
    return { decision: 'deny', reason: SECRET_READ_REASON };
  }
  if (cmd === 'source' || cmd === '.') {
    const target = tokens[1];
    if (target && isSecretPath(target, dir)) {
      if (!isTrustedGrafanaEnv(target, dir)) return { decision: 'deny', reason: SECRET_READ_REASON };
      state.sourcedTrustedSecret = true;
    }
    return null;
  }
  if (state.sourcedTrustedSecret && dumpsEnvVars(tokens)) {
    return { decision: 'deny', reason: SECRET_READ_REASON };
  }
  return null;
}

function isWholeWorktreePathspec(arg) {
  return arg === '.' || arg === './' || arg === ':/';
}

function targetsWholeWorktree(args, valueOpts) {
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (afterDoubleDash) {
      if (isWholeWorktreePathspec(arg)) return true;
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (valueOpts.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith('-') && isWholeWorktreePathspec(arg)) return true;
  }
  return false;
}

function gitViolation(tokens, dir) {
  let gitDir = dir;
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    if (tokens[i] === '-C' && tokens[i + 1]) gitDir = path.resolve(gitDir, tokens[i + 1]);
    i += GIT_OPTIONS_WITH_VALUE.has(tokens[i]) ? 2 : 1;
  }
  const sub = tokens[i];
  const args = tokens.slice(i + 1);
  if (sub === 'push') {
    const parsed = parsePushArgs(args);
    if (parsed.dryRun) return null;
    if (pushesToProtected(parsed, gitDir)) return { decision: 'deny', reason: PUSH_REASON };
    if (isBareForcePush(parsed)) return { decision: 'deny', reason: FORCE_PUSH_REASON };
    return null;
  }
  if (sub === 'reset' && args.includes('--hard')) {
    return { decision: 'deny', reason: DESTRUCTIVE_GIT_REASON };
  }
  if (sub === 'clean') {
    let isDryRun = false;
    let isForce = false;
    for (let j = 0; j < args.length; j += 1) {
      const a = args[j];
      if (a === '--') break;
      if (CLEAN_OPTIONS_WITH_VALUE.has(a)) {
        j += 1;
        continue;
      }
      if ((a.startsWith('-e') && a.length > 2 && !a.startsWith('--')) || a.startsWith('--exclude=')) continue;
      if (a === '--dry-run' || hasShortFlag(a, 'n')) isDryRun = true;
      if (a === '--force' || hasShortFlag(a, 'f')) isForce = true;
    }
    if (isForce && !isDryRun) return { decision: 'deny', reason: DESTRUCTIVE_GIT_REASON };
    return null;
  }
  if (sub === 'checkout') {
    const createsBranch = args.some((a) => a === '-b' || a === '-B' || a === '--orphan');
    const isForceCheckout = args.some((a) => a === '--force' || hasShortFlag(a, 'f'));
    if (!createsBranch && (isForceCheckout || targetsWholeWorktree(args, CHECKOUT_OPTIONS_WITH_VALUE))) {
      return { decision: 'deny', reason: DESTRUCTIVE_GIT_REASON };
    }
    return null;
  }
  if (sub === 'restore') {
    const hasStaged = args.some((a) => a === '--staged' || hasShortFlag(a, 'S'));
    const hasWorktree = args.some((a) => a === '--worktree' || hasShortFlag(a, 'W'));
    if ((!hasStaged || hasWorktree) && targetsWholeWorktree(args, RESTORE_OPTIONS_WITH_VALUE)) {
      return { decision: 'deny', reason: DESTRUCTIVE_GIT_REASON };
    }
    return null;
  }
  return null;
}

function ghViolation(tokens) {
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    i += GH_RUN_OPTIONS_WITH_VALUE.has(tokens[i]) ? 2 : 1;
  }
  if (tokens[i] === 'workflow' && tokens[i + 1] === 'run') {
    for (let j = i + 2; j < tokens.length; j += 1) {
      if (GH_RUN_OPTIONS_WITH_VALUE.has(tokens[j])) j += 1;
      else if (!tokens[j].startsWith('-')) {
        return runsOverProductionData(tokens[j]) ? { decision: 'ask', reason: DATA_REASON } : null;
      }
    }
    return null;
  }
  if (tokens[i] === 'api') {
    const dispatch = tokens.map((token) => /actions\/workflows\/([^/]+)\/dispatches/.exec(token)).find(Boolean);
    if (dispatch && runsOverProductionData(dispatch[1])) return { decision: 'ask', reason: DATA_REASON };
  }
  return null;
}

export function decide(command, cwd = process.cwd()) {
  let dir = cwd;
  const state = { sourcedTrustedSecret: false };
  let firstAsk = null;
  for (const raw of splitCommands(tokenize(command))) {
    const tokens = stripPrefix(raw);
    if (tokens.length === 0) continue;
    if (tokens[0] === 'cd' && tokens[1]) dir = path.resolve(dir, expandHome(tokens[1]));
    const violation =
      tokens[0] === 'git'
        ? gitViolation(tokens, dir)
        : tokens[0] === 'gh'
          ? ghViolation(tokens)
          : secretViolation(tokens, dir, state);
    if (!violation) continue;
    if (violation.decision === 'deny') return violation;
    firstAsk ??= violation;
  }
  return firstAsk;
}

export function readCall(payload) {
  if (payload?.toolCall) {
    const { name, args = {} } = payload.toolCall;
    return name === 'run_command' ? { command: args.CommandLine, cwd: args.Cwd || payload.cwd } : null;
  }
  if (payload?.tool_name === 'Bash') return { command: payload.tool_input?.command, cwd: payload.cwd };
  return null;
}

export function render(violation, client) {
  if (client === 'agy') {
    const decision = violation.decision === 'ask' ? 'force_ask' : violation.decision;
    return { decision, reason: violation.reason };
  }
  const decision = client === 'codex' ? 'deny' : violation.decision;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: violation.reason,
    },
  };
}

async function main() {
  const client = (process.argv.find((arg) => arg.startsWith('--client=')) ?? '--client=claude').split('=')[1];
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const call = readCall(JSON.parse(input));
  if (!call?.command) return;
  const violation = decide(call.command, call.cwd || process.cwd());
  if (violation) process.stdout.write(`${JSON.stringify(render(violation, client))}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`guard: não consegui avaliar o comando (${error.message}); segue sem a trava.\n`);
  });
}
