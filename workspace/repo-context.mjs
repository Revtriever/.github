// Print the clone's instructions, skipping exactly the shared text already read at workspace entry.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function repoContext(root, clone) {
  const file = join(clone, 'AGENTS.md');
  const read = (file) => readFileSync(file, 'utf8');
  if (!existsSync(file)) return read(join(clone, 'README.md'));
  const text = read(file);
  const workspace = join(root, 'AGENTS.md');
  if (!existsSync(workspace)) return text;
  const block = /^<!-- contract:start[^\n]*\n[\s\S]*?^<!-- contract:end -->$/m;
  const shared = read(workspace).match(block)?.[0];
  if (!shared || text.match(block)?.[0] !== shared) return text;
  return text.replace(shared, '');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!process.argv[2]) throw new Error('Uso: node .agents/repo-context.mjs <clone-ou-worktree>');
  process.stdout.write(repoContext(process.cwd(), process.argv[2]));
}
