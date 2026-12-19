import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { useConfig } from './guard.mjs';
import { hintForCommand, renderPostToolUse } from './pr-watch-hint.mjs';

useConfig(JSON.parse(readFileSync(new URL('../test/fixtures/workspace.example.json', import.meta.url), 'utf8')));

describe('pr-watch-hint PostToolUse hook', () => {
  it('returns review hint for gh pr create and @claude review comments', () => {
    const created = hintForCommand('gh pr create --base main --title "fix"');
    assert.ok(created && created.includes('pr-watch.mjs review'));

    const reReview = hintForCommand('gh pr comment 1809 -R acme/acme-fe --body "@claude review"');
    assert.ok(reReview && reReview.includes('pr-watch.mjs review'));
  });

  it('skips drafts and explicit org defaults without stopping other work', () => {
    for (const args of ['--draft', '-d', '-R acme/.github', '--repo=acme/.github']) {
      assert.equal(hintForCommand(`gh pr create ${args}`), null);
    }
    assert.equal(hintForCommand('gh pr ready 42 --undo'), null);
    assert.match(hintForCommand('gh pr ready 42'), /Se a revisao automatica iniciou/);
    assert.doesNotMatch(hintForCommand('gh pr create'), /encerre/);
    assert.doesNotMatch(hintForCommand('gh pr merge 42 -R acme/.github'), /encerre/);
    assert.match(hintForCommand('gh pr create -R other-org/.github'), /pr-watch\.mjs review/);
    assert.match(hintForCommand('gh pr create -R acme/acme-api'), /pr-watch\.mjs review/);
  });

  it('returns merge hint for gh pr merge', () => {
    const merged = hintForCommand('cd acme-fe && gh pr merge 1817 --squash');
    assert.ok(merged && merged.includes('pr-watch.mjs merge --repo <repo> --pr <num>'));
  });

  it('returns null for normal commands and discussion comments without @claude review', () => {
    assert.equal(hintForCommand('npm test'), null);
    assert.equal(hintForCommand('gh pr view 1817'), null);
    assert.equal(hintForCommand('gh pr comment 1817 --body "Obrigado!"'), null);
  });

  it('renders Claude/Codex PostToolUse additionalContext shape cleanly', () => {
    const out = renderPostToolUse('dica');
    assert.deepEqual(out, {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: 'dica',
      },
    });
  });
});
