#!/usr/bin/env bash
# Monta ou atualiza a pasta de trabalho da org: a pasta única onde toda sessão de agente começa.
# Uso: bash org-github/workspace/setup.sh
# Roda de dentro do clone deste repositório, que precisa se chamar org-github e ficar dentro da pasta
# de trabalho. Pode rodar quantas vezes quiser: só reescreve o que vem deste repositório
# (AGENTS.md, os atalhos das skills, a configuração da org, os radares, a trava e a sua ligação
# nos três clientes, e o limite de um nível de subagentes no Claude Code).
# Não toca em AGENTS.local.md, em .agents/local/, nos clones nem nos outros hooks e chaves que já existirem.
# O que é próprio da org (nome, título, repositórios, chave da trava) vem de workspace/workspace.json.
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
WS="$(dirname "$SRC")"
CONFIG="$SRC/workspace/workspace.json"

[ "$(basename "$SRC")" = "org-github" ] || { echo "setup: clone este repositório como <pasta de trabalho>/org-github" >&2; exit 1; }
[ ! -e "$WS/.git" ] || { echo "setup: $WS é um repositório git; a pasta de trabalho é uma pasta comum" >&2; exit 1; }
command -v node > /dev/null || { echo "setup: a trava precisa do node" >&2; exit 1; }
case "$WS" in *" "*) echo "setup: o caminho da pasta de trabalho não pode ter espaço" >&2; exit 1 ;; esac
[ -f "$CONFIG" ] || { echo "setup: falta workspace/workspace.json com a configuração da org" >&2; exit 1; }

config() {
  node -e '
    const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const name = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
    const ok = typeof c.org === "string" && name.test(c.org) && typeof c.product === "string" && c.product.trim() &&
      typeof c.hookKey === "string" && c.hookKey.trim() && Array.isArray(c.repos) && c.repos.every((r) => typeof r === "string" && name.test(r));
    if (!ok) { console.error("setup: workspace.json precisa de org, product, hookKey e repos válidos"); process.exit(1); }
    const value = { org: c.org, product: c.product.trim(), hookKey: c.hookKey.trim(), repos: c.repos.join("\n") }[process.argv[2]];
    if (value) process.stdout.write(value + "\n");
  ' "$CONFIG" "$1"
}
ORG="$(config org)"
PRODUCT="$(config product)"
HOOK_KEY="$(config hookKey)"
REPOS=()
while IFS= read -r repo; do [ -n "$repo" ] && REPOS+=("$repo"); done < <(config repos)
cd "$WS"

echo "== clones"
MISSING=()
for repo in "${REPOS[@]}"; do
  [ -d "$repo" ] && continue
  if gh repo clone "$ORG/$repo" "$repo" > /dev/null 2>&1; then echo "   clonado: $repo"; else MISSING+=("$repo"); fi
done

echo "== AGENTS.md"
for link in CLAUDE.md CLAUDE.local.md; do
  [ ! -e "$link" ] || [ -L "$link" ] || { echo "setup: $link é um arquivo de verdade; passe o conteúdo para AGENTS.local.md e apague" >&2; exit 1; }
done
if [ -f AGENTS.md ] && ! grep -qF '<!-- contract:start' AGENTS.md; then
  echo "setup: já existe um AGENTS.md escrito à mão; passe o que é só desta máquina para AGENTS.local.md e apague" >&2; exit 1
fi
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
printf '# %s\n\n' "$PRODUCT" > "$TMP"
cat "$SRC/workspace/AGENTS.md" >> "$TMP"
bash "$SRC/contract/inject.sh" "$TMP"
cat "$TMP" > AGENTS.md
ln -sfn AGENTS.md CLAUDE.md
[ -f AGENTS.local.md ] || { cp "$SRC/workspace/AGENTS.local.example.md" AGENTS.local.md; echo "   criado AGENTS.local.md: preencha"; }
ln -sfn AGENTS.local.md CLAUDE.local.md

echo "== skills"
mkdir -p .agents/skills .claude/skills
for skill in "$SRC"/skills/shared/*/; do
  name="$(basename "$skill")"
  ln -sfn "../../org-github/skills/shared/$name" ".agents/skills/$name"
  ln -sfn "../../org-github/skills/shared/$name" ".claude/skills/$name"
done
for link in .agents/skills/* .claude/skills/*; do
  [ -L "$link" ] || continue
  target="$(readlink "$link")"
  case "$target" in
    ../../org-github/skills/interface/*)
      rm "$link"
      echo "   atalho de interface removido da raiz (vive no repo de front): $link"
      ;;
    ../../org-github/skills/*)
      [ -e "$link" ] || { rm "$link"; echo "   atalho de skill removida da fonte: $link"; }
      ;;
  esac
done

echo "== configuração, contexto, in-flight e pr-watch"
mkdir -p .agents
cp "$CONFIG" .agents/workspace.json
for script in repo-context in-flight pr-watch; do
  rm -f ".agents/$script.mjs"
  cp "$SRC/workspace/$script.mjs" ".agents/$script.mjs"
  chmod +x ".agents/$script.mjs"
done

echo "== trava"
mkdir -p .agents/guard .codex
cp "$SRC/guard/guard.mjs" .agents/guard/guard.mjs
cp "$SRC/guard/pr-watch-hint.mjs" .agents/guard/pr-watch-hint.mjs
WS="$WS" HOOK_KEY="$HOOK_KEY" node - <<'NODE'
const fs = require('fs');
const guard = `${process.env.WS}/.agents/guard/guard.mjs`;
const prHint = `${process.env.WS}/.agents/guard/pr-watch-hint.mjs`;
const hook = (client, extra = {}) => ({ ...extra, command: `node ${guard} --client=${client}`, timeout: 10 });
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');

const read = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
// Troca só a entrada da trava/lembrete e mantém os outros hooks que a pessoa tiver.
const setHookEntry = (file, event, needle, entry) => {
  const data = read(file);
  data.hooks ??= {};
  const others = (data.hooks[event] ?? []).filter((e) => !JSON.stringify(e).includes(needle));
  data.hooks[event] = [...others, entry];
  write(file, data);
};

setHookEntry('.codex/hooks.json', 'PreToolUse', 'guard.mjs', { matcher: 'Bash', hooks: [hook('codex', { type: 'command' })] });
setHookEntry('.codex/hooks.json', 'PostToolUse', 'pr-watch-hint.mjs', {
  matcher: 'Bash',
  hooks: [{ type: 'command', command: `node ${prHint}`, timeout: 5 }],
});
setHookEntry('.claude/settings.json', 'PreToolUse', 'guard.mjs', {
  matcher: 'Bash',
  hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.agents/guard/guard.mjs" --client=claude', timeout: 10 }],
});
setHookEntry('.claude/settings.json', 'PostToolUse', 'pr-watch-hint.mjs', {
  matcher: 'Bash',
  hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.agents/guard/pr-watch-hint.mjs"', timeout: 5 }],
});
write('.agents/hooks.json', { ...read('.agents/hooks.json'), [process.env.HOOK_KEY]: { PreToolUse: [{ matcher: 'run_command', hooks: [hook('agy')] }] } });
// Só o agente que conversa com a pessoa despacha subagentes (contrato, Delegation). No Claude Code isso é uma chave;
// no Codex e no Antigravity vale o texto do contrato. Um valor que a pessoa já tiver posto nessa chave fica, e as outras variáveis também.
const settings = read('.claude/settings.json');
settings.env = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', ...settings.env };
write('.claude/settings.json', settings);
NODE

echo "== pronto: $WS"
echo "   Codex: abra uma vez nesta pasta, aceite o projeto e aprove a trava em /hooks."
echo "   Confira AGENTS.local.md: é o que vale só nesta máquina."
if [ "${#MISSING[@]}" -gt 0 ]; then
  echo "   Faltou clonar: ${MISSING[*]} (confira 'gh auth status' e o seu acesso); rode de novo depois." >&2
  exit 1
fi
