#!/usr/bin/env node
// Lembrete leve (nao-bloqueante) em PostToolUse para Claude Code e Codex:
// quando o agente executa `gh pr create`, `gh pr merge` ou comenta `@claude review`,
// devolve 1 linha de additionalContext lembrando de armar `.agents/pr-watch.mjs` em background.
// Nunca bloqueia, nunca reescreve stdout e falha silenciosamente em qualquer erro.
import { pathToFileURL } from 'node:url';
import { readCall, splitCommands, tokenize, workspaceConfig } from './guard.mjs';

const PR_REVIEW_HINT =
  'Se a revisao automatica iniciou, acompanhe uma vez em background: `node .agents/pr-watch.mjs review --repo <repo> --pr <num>`. Guarde a saida.';

const PR_MERGE_HINT =
  'Lembrete automatico: dispare `node .agents/pr-watch.mjs merge --repo <repo> --pr <num>` em background para acompanhar CI + deploy + prod-check. Guarde a saida.';

function stripEnvPrefix(tokens) {
  let i = 0;
  while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]) || tokens[i] === 'command')) i += 1;
  return tokens.slice(i);
}

function isOrgDefaultsRepo(value) {
  const org = workspaceConfig()?.org;
  return typeof org === 'string' && org !== '' && value.toLowerCase() === `${org}/.github`.toLowerCase();
}

export function hintForCommand(command) {
  if (!command || typeof command !== 'string') return null;
  for (const raw of splitCommands(tokenize(command))) {
    const tokens = stripEnvPrefix(raw);
    if (tokens[0] !== 'gh' || tokens[1] !== 'pr') continue;
    if (tokens[2] === 'merge') return PR_MERGE_HINT;
    const orgDefaults = tokens.some((token, i) => {
      const inline = /^(?:--repo=|-R)(.+)$/.exec(token)?.[1];
      const value = inline ?? (['-R', '--repo'].includes(tokens[i - 1]) ? token : null);
      return value !== null && isOrgDefaultsRepo(value);
    });
    if (orgDefaults || tokens.includes('--draft') || tokens.includes('-d')) continue;
    if (tokens[2] === 'create' || (tokens[2] === 'ready' && !tokens.includes('--undo'))) return PR_REVIEW_HINT;
    if (tokens[2] === 'comment' && /@claude\s+review\b/i.test(command)) return PR_REVIEW_HINT;
  }
  return null;
}

export function renderPostToolUse(hint) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: hint,
    },
  };
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  if (!input.trim()) return;
  const payload = JSON.parse(input);
  if (payload?.tool_response?.is_error || payload?.error) return;
  const call = readCall(payload);
  const hint = hintForCommand(call?.command);
  if (hint) process.stdout.write(`${JSON.stringify(renderPostToolUse(hint))}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => {});
}
