import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyProdCheckOutput,
  computeEffectiveSince,
  evaluateMergeRuns,
  evaluateReviewSnapshot,
  formatTextOutput,
  isClaudeTriggerComment,
  normalizeRepo,
  parseArgs,
  parseReviewComment,
  resolveMergeSha,
  fetchCommitRuns,
  localCloneName,
  reviewHistory,
  useConfig,
} from './pr-watch.mjs';

const fixturePath = fileURLToPath(new URL('../test/fixtures/workspace.example.json', import.meta.url));
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
useConfig(fixture);

describe('pr-watch CLI parsing & repo normalization', () => {
  it('normalizes short names and org-github alias', () => {
    assert.equal(normalizeRepo('acme-fe'), 'acme/acme-fe');
    assert.equal(normalizeRepo('org-github'), 'acme/.github');
    assert.equal(normalizeRepo('.github'), 'acme/.github');
    assert.equal(normalizeRepo('acme/custom'), 'acme/custom');
  });

  it('does not report a clean review or authorize an org-github merge', () => {
    const result = JSON.parse(execFileSync(process.execPath, [
      `${import.meta.dirname}/pr-watch.mjs`, 'review', '--repo', 'org-github', '--pr', '1', '--json',
    ], { env: { ...process.env, AGENTS_WORKSPACE_CONFIG: fixturePath } }));
    assert.equal(result.verdict, 'SEM_REVISAO_AUTOMATICA');
    assert.equal(result.repo, 'acme/.github');
    assert.match(result.action, /autorizacao escrita do mantenedor.*PR e SHA apos a revisao/);
  });

  it('refuses to run without the org config', () => {
    assert.throws(() => execFileSync(process.execPath, [
      `${import.meta.dirname}/pr-watch.mjs`, 'review', '--repo', 'acme-api', '--pr', '1', '--once',
    ], { env: { ...process.env, AGENTS_WORKSPACE_CONFIG: '/nonexistent/workspace.json' }, stdio: 'pipe' }),
    /falta a configuracao da org/);
  });

  it('parses review and merge options cleanly', () => {
    const rev = parseArgs(['node', 'pr-watch.mjs', 'review', '--repo', 'acme-fe', '--pr', '1817', '--once', '--json']);
    assert.equal(rev.mode, 'review');
    assert.equal(rev.repo, 'acme/acme-fe');
    assert.equal(rev.pr, 1817);
    assert.equal(rev.once, true);
    assert.equal(rev.json, true);

    const mrg = parseArgs(['node', 'pr-watch.mjs', 'merge', '-R', 'acme-api', '--sha', '4d2b584', '--no-prod-check']);
    assert.equal(mrg.mode, 'merge');
    assert.equal(mrg.repo, 'acme/acme-api');
    assert.equal(mrg.sha, '4d2b584');
    assert.equal(mrg.noProdCheck, true);
  });

  it('requires one immutable merge target and rejects movable refs', () => {
    const parse = (...args) => parseArgs(['node', 'pr-watch.mjs', 'merge', '-R', 'acme-fe', ...args]);
    assert.equal(parse('--pr', '2133').pr, 2133);
    for (const args of [[], ['--pr', '0'], ['--sha', 'main'], ['--sha', ''], ['--pr', '4', '--sha', 'abcdef0']]) {
      assert.throws(() => parse(...args), /--pr|--sha/);
    }
  });

  it('resolves the merged PR once, without falling back to main or a test merge', async () => {
    const oid = '92a3fcef45fea01ec385784e16a84ac5c625cafd';
    const target = { repo: 'acme/acme-fe', pr: 2133 };
    const merged = { state: 'MERGED', baseRefName: 'main', mergeCommit: { oid } };
    assert.equal(await resolveMergeSha(target, async (args) => {
      assert.deepEqual(args.slice(0, 5), ['pr', 'view', '2133', '-R', target.repo]);
      return merged;
    }), oid);
    for (const invalid of [{ state: 'OPEN' }, { baseRefName: 'other' }, { mergeCommit: null }]) {
      await assert.rejects(resolveMergeSha(target, async () => ({ ...merged, ...invalid })), /merge/);
    }
    await assert.rejects(resolveMergeSha({ repo: target.repo, sha: 'aaaabbb' }, async () => ({ sha: oid })), /SHA/);
  });

  it('rejects invalid mode or missing required args', () => {
    assert.throws(() => parseArgs(['node', 'pr-watch.mjs', 'unknown']), /modo invalido/);
    assert.throws(() => parseArgs(['node', 'pr-watch.mjs', 'review', '--repo', 'acme-fe']), /--pr/);
    assert.throws(() => parseArgs(['node', 'pr-watch.mjs', 'merge']), /--repo/);
  });
});

describe('parseReviewComment', () => {
  it('parses clean pass with no findings', () => {
    const parsed = parseReviewComment({
      author: { login: 'claude' },
      createdAt: '2026-12-03T00:05:43Z',
      body: '**Nenhum achado.** Li o commit `326b7ab` contra REVIEW.md e o corpo do PR.',
    });
    assert.equal(parsed.kind, 'review');
    assert.equal(parsed.reviewedSha, '326b7ab');
    assert.equal(parsed.blockersCount, 0);
    assert.equal(parsed.notesCount, 0);
    assert.equal(parsed.isTier3, false);
    assert.equal(parsed.readNumber, null);
  });

  it('parses Tier 3 prefix before Li o commit and counts blockers vs notes', () => {
    const parsed = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-03T00:05:17Z',
      body: '[Faixa 3: requer sign-off] Li o commit `8bd1493`. 1 achado: 0 bloqueiam, 1 nota.\n\n**Notas**\n- detalhe',
    });
    assert.equal(parsed.kind, 'review');
    assert.equal(parsed.isTier3, true);
    assert.equal(parsed.reviewedSha, '8bd1493');
    assert.equal(parsed.blockersCount, 0);
    assert.equal(parsed.notesCount, 1);
  });

  it('parses the clean and blocked openers from pr-review', () => {
    const parse = body => parseReviewComment({ author: { login: 'claude' }, body });
    const clean = parse('Li o commit `326b7ab`. 0 bloqueios, 0 notas.');
    assert.equal(clean.blockersCount, 0);
    const blocked = parse('Segunda leitura. Li o commit `8bd1493`. 1 bloqueio, 1 nota. [Faixa 3: requer sign-off]');
    assert.equal(blocked.blockersCount, 1);
    assert.equal(blocked.notesCount, 1);
    assert.equal(blocked.isTier3, true);
    assert.equal(blocked.readNumber, 2);
  });

  it('parses second read with blockers, seventh read refusal and CI crash notice', () => {
    const second = parseReviewComment({
      author: { login: 'claude' },
      createdAt: '2026-12-03T01:00:00Z',
      body: 'Segunda leitura. Li o commit `abcdef1`. 2 achados: 1 bloqueia, 1 nota.',
    });
    assert.equal(second.readNumber, 2);
    assert.equal(second.blockersCount, 1);
    assert.equal(second.notesCount, 1);

    const seventh = parseReviewComment({
      author: { login: 'claude' },
      createdAt: '2026-12-03T02:00:00Z',
      body: '**Sétima leitura: não li.** Este PR já teve 6 leituras.',
    });
    assert.equal(seventh.kind, 'seventh_read_refusal');

    const crash = parseReviewComment({
      author: { login: 'github-actions[bot]' },
      createdAt: '2026-12-03T02:05:00Z',
      body: '**Revisão do Claude não publicada.** Verifique os logs do workflow.',
    });
    assert.equal(crash.kind, 'crash');
  });

  it('counts blockers in every opener wording the reviewer has used, and flags an opener with no count', () => {
    const verbForm = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T05:51:00Z',
      body: 'Li o commit `2d4a04e`. 1 achado bloqueia, 2 notas.\n\n**Bloqueia**\n- detalhe',
    });
    assert.equal(verbForm.blockersCount, 1);
    assert.equal(verbForm.blockersParsed, true);
    assert.equal(verbForm.notesCount, 2);

    const nounForm = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T06:00:00Z',
      body: 'Quarta leitura. [Faixa 3: requer sign-off] Li o commit `c054818`. 0 bloqueios, 2 notas.',
    });
    assert.equal(nounForm.blockersCount, 0);
    assert.equal(nounForm.blockersParsed, true);
    assert.equal(nounForm.isTier3, true);
    assert.equal(nounForm.readNumber, 4);

    const nounFormBlocked = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T06:05:00Z',
      body: 'Segunda leitura. Li o commit `c054818`. 2 bloqueios, 1 nota.',
    });
    assert.equal(nounFormBlocked.blockersCount, 2);

    const refusal = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-04T12:50:00Z',
      body: '**Terceira leitura: não li.** Este PR já teve 2 leituras; feche os bloqueios com prova no commit.',
    });
    assert.equal(refusal.kind, 'review');
    assert.equal(refusal.blockersParsed, false);

    const unboldedClean = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-08T10:00:00Z',
      body: 'Segunda leitura. Li o commit `fa6c777`. Nenhum achado. Li só o que mudou.',
    });
    assert.equal(unboldedClean.blockersParsed, false);
  });

  it('ignores discussion comments and detects @claude review triggers', () => {
    assert.equal(parseReviewComment({ author: { login: 'ana-acme' }, body: 'Li o commit `1234567`' }), null);
    assert.equal(isClaudeTriggerComment({ author: { login: 'ana-acme' }, body: '@claude review' }), true);
    assert.equal(isClaudeTriggerComment({ author: { login: 'claude' }, body: '@claude review' }), false);
  });

  it('parses multiline [Faixa 3] headers (standalone tag, with explanation, and QA preamble)', () => {
    const standalone = parseReviewComment({
      author: { login: 'claude' },
      createdAt: '2026-12-05T14:20:21Z',
      body: '[Faixa 3: requer sign-off]\nLi o commit `85a978b`. 2 achados: 0 bloqueiam, 2 notas.\n\n**Notas**\n- detalhe',
    });
    assert.equal(standalone?.kind, 'review');
    assert.equal(standalone?.isTier3, true);
    assert.equal(standalone?.reviewedSha, '85a978b');
    assert.equal(standalone?.blockersCount, 0);
    assert.equal(standalone?.notesCount, 2);
    assert.match(standalone?.firstLine ?? '', /^\[Faixa 3: requer sign-off\] Li o commit `85a978b`/);

    const standaloneClean = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T15:00:00Z',
      body: '[Faixa 3: requer sign-off]\n**Nenhum achado.** Li o commit `9456435` contra REVIEW.md e o corpo do PR.',
    });
    assert.equal(standaloneClean?.kind, 'review');
    assert.equal(standaloneClean?.isTier3, true);
    assert.equal(standaloneClean?.reviewedSha, '9456435');
    assert.equal(standaloneClean?.blockersCount, 0);
    assert.equal(standaloneClean?.notesCount, 0);

    const withReasonAndBlank = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T16:00:00Z',
      body: '[Faixa 3: requer sign-off] Pacote nativo altera build e exige sign-off.\n\nLi o commit `1898e54`. 4 achados: 2 bloqueiam, 2 notas.',
    });
    assert.equal(withReasonAndBlank?.kind, 'review');
    assert.equal(withReasonAndBlank?.isTier3, true);
    assert.equal(withReasonAndBlank?.reviewedSha, '1898e54');
    assert.equal(withReasonAndBlank?.blockersCount, 2);
    assert.equal(withReasonAndBlank?.notesCount, 2);

    const withQaPreamble = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-01T10:10:00Z',
      body: '**Rodada de QA:** 01/12 — 8 ✓ · 0 ✗ · 0 ⊘.\n\nLi o commit `6d4e842`. 1 achado: 0 bloqueiam, 1 nota.',
    });
    assert.equal(withQaPreamble?.kind, 'review');
    assert.equal(withQaPreamble?.isTier3, false);
    assert.equal(withQaPreamble?.reviewedSha, '6d4e842');
    assert.equal(withQaPreamble?.notesCount, 1);
  });

  it('parses ordinal after Nenhum achado or bolded without misreading body mentions, and ignores HTML-marked bot comments', () => {
    const afterClean = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T17:00:00Z',
      body: '**Nenhum achado.** Terceira leitura. Li o commit `46b59fc` contra REVIEW.md.',
    });
    assert.equal(afterClean?.readNumber, 3);
    assert.equal(afterClean?.blockersCount, 0);

    const boldOrdinal = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T17:05:00Z',
      body: '**Segunda leitura.** Li o commit `99b151a` contra REVIEW.md. 1 achado: 0 bloqueiam, 1 nota.',
    });
    assert.equal(boldOrdinal?.readNumber, 2);
    assert.equal(boldOrdinal?.notesCount, 1);

    const mentionAfterCommit = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T17:10:00Z',
      body: 'Terceira leitura. **Nenhum achado.** Li o commit `c84e1dc` e a nota da segunda leitura.',
    });
    assert.equal(mentionAfterCommit?.readNumber, 3);

    const inlineTier3 = parseReviewComment({
      author: { login: 'claude[bot]' },
      createdAt: '2026-12-05T17:12:00Z',
      body: 'Segunda leitura. **Nenhum achado.** [Faixa 3: requer sign-off] Li o commit `d67a132` contra REVIEW.md.',
    });
    assert.equal(inlineTier3?.readNumber, 2);
    assert.equal(inlineTier3?.isTier3, true);

    assert.equal(
      parseReviewComment({
        author: { login: 'claude' },
        createdAt: '2026-12-05T14:18:35Z',
        body: '<!-- regras-revisor -->\n**Regras em dia.**\n\nLi o commit `85a978b`.',
      }),
      null,
    );
    assert.equal(
      parseReviewComment({
        author: { login: 'claude' },
        createdAt: '2026-12-05T14:19:00Z',
        body: 'Comentario solto de discussao.\nLi o commit `85a978b`.',
      }),
      null,
    );
  });
});

describe('evaluateReviewSnapshot (deterministic state machine)', () => {
  const baseSnapshot = {
    headRefOid: '3e6f72a900000000000000000000000000000000',
    latestCommitDate: '2026-12-03T14:46:50Z',
    comments: [],
    statusCheckRollup: [{ name: 'review', status: 'IN_PROGRESS', conclusion: '' }],
    claudeWorkflowRuns: [],
  };

  const green = { name: 'PR check', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const clean = {
    author: { login: 'claude' }, createdAt: '2026-12-03T14:50:00Z',
    body: '**Nenhum achado.** Li o commit `3e6f72a`.',
  };
  const reviewed = { ...baseSnapshot, comments: [clean], statusCheckRollup: [green] };

  it('requires the entire reported SHA even for late reviews and --since, and counts stale reads', () => {
    const stale = { ...clean, body: 'Li o commit `3e6f72af`. 0 bloqueios, 1 nota.' };
    for (const since of [null, '2026-12-03T14:48:00Z']) {
      const result = evaluateReviewSnapshot({ ...reviewed, comments: [stale] }, since);
      assert.equal(result.verdict, 'REVISAO_DESATUALIZADA');
      assert.equal(result.done, true);
      assert.equal(result.readCount, 1);
      assert.match(result.action, /@claude review/);
    }
    const sixth = { ...stale, body: 'Sexta leitura. ' + stale.body };
    assert.equal(evaluateReviewSnapshot({ ...reviewed, comments: [sixth] }).verdict, 'TETO_6_LEITURAS');
    assert.equal(evaluateReviewSnapshot({ ...reviewed, comments: [stale, clean] }).readCount, 2);
    assert.equal(evaluateReviewSnapshot({ ...reviewed, comments: [stale, clean] }).verdict, 'LIMPO');
    assert.equal(evaluateReviewSnapshot({ ...reviewed, headRefOid: null }).verdict, 'PARECER_ILEGIVEL');
    const unsigned = { ...clean, body: '**Nenhum achado.**' };
    assert.equal(evaluateReviewSnapshot({ ...reviewed, comments: [clean, unsigned] }).verdict, 'PARECER_ILEGIVEL');
  });

  it('rejects ambiguous commit prefixes and ignores unrelated workflow dispatches', () => {
    const commits = [{ oid: reviewed.headRefOid }, { oid: '3e6f72a'.padEnd(40, 'b') }];
    assert.equal(evaluateReviewSnapshot({ ...reviewed, commits }).verdict, 'PARECER_ILEGIVEL');
    const other = { event: 'workflow_dispatch', headSha: commits[1].oid, status: 'completed', conclusion: 'failure' };
    assert.equal(evaluateReviewSnapshot({ ...reviewed, claudeWorkflowRuns: [other] }).verdict, 'LIMPO');
  });

  it('does not mistake a green docs job for the code check', () => {
    const docs = { ...green, name: 'regras', workflowName: 'regras' };
    for (const [repo, workflowName, name] of [['acme-api', 'PR check', 'PR check'], ['acme-fe', 'PR check', 'PR check'], ['acme-mobile', 'CI', 'verify']]) {
      const snapshot = { ...reviewed, repo, statusCheckRollup: [docs] };
      assert.equal(evaluateReviewSnapshot(snapshot).verdict, 'CHECK_NAO_CONFIRMADO');
      const check = { ...green, workflowName, name };
      snapshot.statusCheckRollup.push({ ...check, conclusion: 'SKIPPED' });
      assert.equal(evaluateReviewSnapshot(snapshot).verdict, 'CHECK_NAO_CONFIRMADO');
      snapshot.statusCheckRollup.push(check);
      assert.equal(evaluateReviewSnapshot(snapshot).verdict, 'LIMPO');
    }
  });

  it('does not reuse a review before a new trigger even with --since', () => {
    const trigger = { author: { login: 'ana-acme' }, createdAt: '2026-12-03T14:51:00Z', body: '@claude review' };
    const snapshot = { ...reviewed, comments: [clean, trigger] };
    assert.equal(evaluateReviewSnapshot(snapshot, '2026-12-03T14:40:00Z').verdict, 'PENDENTE');
  });

  it('waits for review completion and rejects missing, failed or unknown checks after publication', () => {
    assert.equal(evaluateReviewSnapshot({ ...baseSnapshot, comments: [clean] }).verdict, 'PENDENTE');
    const failure = { ...green, name: 'review', conclusion: 'FAILURE' };
    assert.equal(evaluateReviewSnapshot({ ...reviewed, statusCheckRollup: [failure] }).verdict, 'REVISAO_FALHOU');
    for (const checks of [null, [], [{ ...green, conclusion: '' }], [{ ...green, conclusion: 'CANCELLED' }], [{ state: 'UNKNOWN' }]]) {
      assert.equal(evaluateReviewSnapshot({ ...reviewed, statusCheckRollup: checks }).verdict, 'CHECK_FALHOU');
    }
    const run = { event: 'pull_request', headSha: reviewed.headRefOid, status: 'completed', conclusion: 'cancelled' };
    assert.equal(evaluateReviewSnapshot({ ...reviewed, claudeWorkflowRuns: [run] }).verdict, 'REVISAO_FALHOU');
    assert.equal(evaluateReviewSnapshot({ ...reviewed, claudeWorkflowRuns: null }).verdict, 'REVISAO_FALHOU');
    const job = { ...green, workflowName: 'regras', name: 'revisor' };
    const cancelled = { ...job, conclusion: 'CANCELLED', startedAt: '2026-12-11T13:57:58Z' };
    const retry = { ...job, startedAt: '2026-12-11T14:00:38Z' };
    const skipped = { ...green, name: 'integration', conclusion: 'SKIPPED' };
    assert.equal(evaluateReviewSnapshot({ ...reviewed, statusCheckRollup: [cancelled, retry, skipped] }).verdict, 'LIMPO');
  });

  it('stays PENDENTE while Claude Review is running', () => {
    const res = evaluateReviewSnapshot(baseSnapshot);
    assert.equal(res.done, false);
    assert.equal(res.verdict, 'PENDENTE');
  });

  it('returns PARECER_ILEGIVEL when the review opener carries no parseable blocker count', () => {
    const res = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [{ name: 'review', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: 'Li o commit `3e6f72a`. Dois bloqueios e uma nota.',
        },
      ],
    });
    assert.equal(res.done, true);
    assert.equal(res.verdict, 'PARECER_ILEGIVEL');
  });

  it('returns BLOQUEIOS_LEITURA_1, not SO_NOTAS, when the opener says "1 achado bloqueia"', () => {
    const res = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [{ name: 'review', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: 'Li o commit `3e6f72a`. 1 achado bloqueia, 2 notas.',
        },
      ],
    });
    assert.equal(res.verdict, 'BLOQUEIOS_LEITURA_1');
  });

  it('returns LIMPO when clean review arrives and checks pass', () => {
    const res = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [{ name: 'review', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: '**Nenhum achado.** Li o commit `3e6f72a` contra REVIEW.md.',
        },
      ],
    });
    assert.equal(res.done, true);
    assert.equal(res.verdict, 'LIMPO');
    assert.equal(res.readCount, 1);
  });

  it('returns BLOQUEIOS_LEITURA_1 on read 1 and BLOQUEIOS_LEITURA_2 on read 2 with blockers', () => {
    const read1 = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [{ name: 'review', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: 'Li o commit `3e6f72a`. 2 achados: 1 bloqueia, 1 nota.',
        },
      ],
    });
    assert.equal(read1.done, true);
    assert.equal(read1.verdict, 'BLOQUEIOS_LEITURA_1');

    const read2 = evaluateReviewSnapshot({
      ...baseSnapshot,
      latestCommitDate: '2026-12-03T15:00:00Z',
      headRefOid: '9999999000000000000000000000000000000000',
      statusCheckRollup: [],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: 'Li o commit `3e6f72a`. 2 achados: 1 bloqueia, 1 nota.',
        },
        {
          author: { login: 'ana-acme' },
          createdAt: '2026-12-03T15:01:00Z',
          body: '@claude review',
        },
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T15:05:00Z',
          body: 'Segunda leitura. Li o commit `9999999`. 1 achado: 1 bloqueia, 0 notas.',
        },
      ],
    });
    assert.equal(read2.done, true);
    assert.equal(read2.verdict, 'BLOQUEIOS_LEITURA_2');
    assert.equal(read2.readCount, 2);
  });

  it('returns TETO_6_LEITURAS on the sixth read with blockers', () => {
    const res = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [{ name: 'review', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: 'Sexta leitura. Li o commit `3e6f72a`. 1 achado: 1 bloqueia, 0 notas.',
        },
      ],
    });
    assert.equal(res.verdict, 'TETO_6_LEITURAS');
    assert.equal(res.readCount, 6);
  });

  it('waits after @claude review trigger even if an older review already matched headSha', () => {
    const res = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: 'Li o commit `3e6f72a`. 1 achado: 1 bloqueia, 0 notas.',
        },
        {
          author: { login: 'ana-acme' },
          createdAt: '2026-12-03T14:52:00Z',
          body: '@claude review',
        },
      ],
      claudeWorkflowRuns: [{ status: 'in_progress', conclusion: '', createdAt: '2026-12-03T14:52:05Z' }],
    });
    assert.equal(res.done, false);
    assert.equal(res.verdict, 'PENDENTE');
    assert.equal(computeEffectiveSince({ latestCommitDate: baseSnapshot.latestCommitDate, comments: [{ author: { login: 'ana-acme' }, createdAt: '2026-12-03T14:52:00Z', body: '@claude review' }] }), Date.parse('2026-12-03T14:52:00Z'));
  });

  it('returns FAIXA_3_SIGN_OFF when clean but flagged Tier 3, and CHECK_FALHOU when mobile CI fails', () => {
    const tier3 = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [{ name: 'review', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: '[Faixa 3: requer sign-off] Li o commit `3e6f72a`. 1 achado: 0 bloqueiam, 1 nota.',
        },
      ],
    });
    assert.equal(tier3.done, true);
    assert.equal(tier3.verdict, 'FAIXA_3_SIGN_OFF');

    const checkFail = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [
        { name: 'review', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'CI', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-03T14:50:00Z',
          body: '**Nenhum achado.** Li o commit `3e6f72a` contra REVIEW.md.',
        },
      ],
    });
    assert.equal(checkFail.done, true);
    assert.equal(checkFail.verdict, 'CHECK_FALHOU');
  });

  it('returns REVISAO_FALHOU when review workflow crashes without comment', () => {
    const crashed = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [{ name: 'review', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/run/1' }],
      comments: [],
    });
    assert.equal(crashed.done, true);
    assert.equal(crashed.verdict, 'REVISAO_FALHOU');
  });

  it('recognizes multiline [Faixa 3] review as FAIXA_3_SIGN_OFF and ignores unrelated claude-review workflow failures', () => {
    const tier3Multiline = evaluateReviewSnapshot({
      ...baseSnapshot,
      headRefOid: '85a978b000000000000000000000000000000000',
      latestCommitDate: '2026-12-05T14:14:48Z',
      statusCheckRollup: [{ name: 'regras', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: [
        {
          author: { login: 'claude' },
          createdAt: '2026-12-05T14:18:35Z',
          body: '<!-- regras-revisor -->\n**Regras em dia.**',
        },
        {
          author: { login: 'claude' },
          createdAt: '2026-12-05T14:20:21Z',
          body: '[Faixa 3: requer sign-off]\nLi o commit `85a978b`. 2 achados: 0 bloqueiam, 2 notas.',
        },
      ],
    });
    assert.equal(tier3Multiline.done, true);
    assert.equal(tier3Multiline.verdict, 'FAIXA_3_SIGN_OFF');
    assert.equal(tier3Multiline.readCount, 1);

    const unrelatedFailures = evaluateReviewSnapshot({
      ...baseSnapshot,
      statusCheckRollup: [],
      comments: [],
      claudeWorkflowRuns: [
        {
          event: 'pull_request',
          headSha: 'ffffffffffffffffffffffffffffffffffffffff',
          status: 'completed',
          conclusion: 'failure',
          createdAt: '2026-12-03T14:48:00Z',
        },
        {
          event: 'issue_comment',
          headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          status: 'completed',
          conclusion: 'failure',
          createdAt: '2026-12-03T14:48:10Z',
        },
      ],
    });
    assert.equal(unrelatedFailures.done, false);
    assert.equal(unrelatedFailures.verdict, 'PENDENTE');
  });
});

describe('evaluateMergeRuns & classifyProdCheckOutput', () => {
  it('requires successful deploy evidence and matches the Grafana result to the watched commit', () => {
    const ci = { workflowName: 'CI', status: 'completed', conclusion: 'success' };
    const skipped = { ...ci, workflowName: 'deploy prod', conclusion: 'skipped' };
    assert.equal(evaluateMergeRuns([ci, skipped], { elapsedSec: 180, ciSuccessAtSec: 20 }).verdict, 'SEM_DEPLOY');
    assert.equal(evaluateMergeRuns([ci, { ...skipped, conclusion: '' }]).verdict, 'DEPLOY_FALHOU');
    const output = '== resultado\na versão 4d2b584 está atendendo em 1 serviço(s)';
    assert.equal(classifyProdCheckOutput(output, '4d2b584').verdict, 'PROD_NAO_CONFERIDA');
    assert.equal(classifyProdCheckOutput(output, 'abcdef1').verdict, 'PROD_NAO_CONFERIDA');
    assert.equal(classifyProdCheckOutput('== commit 4d2b584 (a versão 4d2b584 está atendendo)').verdict, 'PROD_NAO_CONFERIDA');
  });

  it('links a catalog-tip deployment only through the actual checkout of the CI commit', async () => {
    const sha = 'a'.repeat(40);
    const repo = 'acme/acme-api';
    const ci = { databaseId: 1, headSha: sha, headBranch: 'main', workflowName: 'CI', event: 'push',
      status: 'completed', conclusion: 'success', updatedAt: '2026-12-06T22:21:45Z' };
    const deploy = { ...ci, workflowName: 'deploy prod', databaseId: 2, event: 'workflow_run',
      headSha: 'b'.repeat(40), createdAt: '2026-12-06T22:21:50Z' };
    const query = async (args) => {
      if (args[1] === 'view') return { jobs: [{ name: 'deploy', steps: [{ name: 'smoke', conclusion: 'success' }] }] };
      if (args.includes('--created')) return [deploy];
      return args.includes('push') ? [ci] : [];
    };
    const check = async (log) => evaluateMergeRuns(await fetchCommitRuns(repo, sha, query, async () => log), { repo }).verdict;
    const prefix = 'deploy\tUNKNOWN STEP\t2026-12-06T22:21:54.3802557Z   ref: ';
    assert.equal(await check(prefix + sha), 'PIPELINE_OK');
    assert.equal(await check(prefix + deploy.headSha + '\n' + prefix + sha), 'SEM_DEPLOY');
    assert.equal(await check(''), 'SEM_DEPLOY');
    deploy.status = 'in_progress';
    deploy.conclusion = '';
    assert.equal(await check(''), 'PENDENTE');
  });

  it('recognizes observability only when apply and drift reached prod', async () => {
    const repo = 'acme/acme-observability';
    const sha = 'c'.repeat(40);
    const apply = { headBranch: 'main', headSha: sha, event: 'push', workflowName: 'apply', status: 'completed', conclusion: 'success' };
    const steps = [{ name: 'apply em prod', conclusion: 'success' }, { name: 'drift em prod', conclusion: 'success' }];
    const query = async (args) => args[1] === 'view' ? { jobs: [{ name: 'prod', steps }] } : args.includes('push') ? [apply] : [];
    assert.equal(evaluateMergeRuns(await fetchCommitRuns(repo, sha, query), { repo }).verdict, 'PIPELINE_OK');
    steps[1].conclusion = 'skipped';
    assert.equal(evaluateMergeRuns(await fetchCommitRuns(repo, sha, query), { repo }).verdict, 'SEM_DEPLOY');
  });

  it('checks the API and both web smoke steps because a superseded deploy can finish green', () => {
    const ci = { workflowName: 'CI', status: 'completed', conclusion: 'success' };
    const web = { ...ci, workflowName: 'deploy prod', smoke: 'success' };
    const admin = { ...ci, workflowName: 'deploy admin prod', smoke: 'success' };
    const fe = { repo: 'acme/acme-fe' };
    assert.equal(evaluateMergeRuns([ci, web, admin], fe).verdict, 'PIPELINE_OK');
    assert.equal(evaluateMergeRuns([ci, web], fe).verdict, 'SEM_DEPLOY');
    assert.equal(evaluateMergeRuns([ci, web, { ...admin, smoke: 'skipped' }], fe).verdict, 'SUPERSEDED');
    assert.equal(evaluateMergeRuns([ci, { ...web, smoke: null }], { repo: 'acme-api' }).verdict, 'SEM_DEPLOY');
  });

  it('waits during CI, waits grace window for deploy trigger, then returns PIPELINE_OK', () => {
    assert.equal(
      evaluateMergeRuns([{ workflowName: 'CI', status: 'in_progress', conclusion: '' }], { elapsedSec: 30 }).verdict,
      'PENDENTE',
    );
    assert.equal(
      evaluateMergeRuns([{ workflowName: 'CI', status: 'completed', conclusion: 'success' }], {
        elapsedSec: 110,
        ciSuccessAtSec: 100,
      }).verdict,
      'PENDENTE',
    );
    assert.equal(
      evaluateMergeRuns(
        [
          { workflowName: 'CI', status: 'completed', conclusion: 'success' },
          { workflowName: 'deploy prod', status: 'completed', conclusion: 'success' },
        ],
        { elapsedSec: 300, ciSuccessAtSec: 100 },
      ).verdict,
      'PIPELINE_OK',
    );
  });

  it('waits while rerun spot or rerun spot-killed jobs is active or in attempt-1 grace after failure', () => {
    assert.equal(
      evaluateMergeRuns([
        { workflowName: 'CI', status: 'completed', conclusion: 'failure' },
        { workflowName: 'rerun spot-killed jobs', status: 'queued', conclusion: '' },
      ]).verdict,
      'PENDENTE',
    );
    assert.equal(
      evaluateMergeRuns([
        { workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'success', updatedAt: '2026-12-05T17:33:14Z' },
        { workflowName: 'deploy prod', event: 'workflow_run', status: 'completed', conclusion: 'failure', attempt: 1, createdAt: '2026-12-05T17:33:17Z', updatedAt: '2026-12-05T17:35:52Z' },
        { workflowName: 'rerun spot', event: 'workflow_run', status: 'in_progress', conclusion: '', createdAt: '2026-12-05T17:35:55Z' },
      ]).verdict,
      'PENDENTE',
    );
    // 3s gap between deploy attempt-1 failure and rerun spot spawning
    assert.equal(
      evaluateMergeRuns(
        [
          { workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'success', updatedAt: '2026-12-05T17:33:14Z' },
          { workflowName: 'deploy prod', event: 'workflow_run', status: 'completed', conclusion: 'failure', attempt: 1, createdAt: '2026-12-05T17:33:17Z', updatedAt: '2026-12-05T17:35:52Z' },
        ],
        { elapsedSec: 105, failureAtSec: 100 },
      ).verdict,
      'PENDENTE',
    );
    // Fails immediately once rerun spot completed after the failure without re-running it
    assert.equal(
      evaluateMergeRuns(
        [
          { workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'failure', attempt: 1, updatedAt: '2026-12-03T20:24:51Z' },
          { workflowName: 'rerun spot', event: 'workflow_run', status: 'completed', conclusion: 'success', createdAt: '2026-12-03T20:24:55Z', updatedAt: '2026-12-03T20:25:03Z' },
        ],
        { elapsedSec: 105, failureAtSec: 100 },
      ).verdict,
      'CI_FALHOU',
    );
    // Attempt 2 failure is not eligible for spot rerun and fails immediately
    assert.equal(
      evaluateMergeRuns(
        [
          { workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'success', updatedAt: '2026-12-05T17:33:14Z' },
          { workflowName: 'deploy prod', event: 'workflow_run', status: 'completed', conclusion: 'failure', attempt: 2, createdAt: '2026-12-05T17:33:17Z', updatedAt: '2026-12-05T17:40:00Z' },
        ],
        { elapsedSec: 105, failureAtSec: 100 },
      ).verdict,
      'DEPLOY_FALHOU',
    );
  });

  it('ignores rerun spot, non-merge events, skipped deploys, and stale workflow_run deploys before CI finishes', () => {
    // Only rerun spot + skipped deploy + manual workflow_dispatch must NOT produce PIPELINE_OK
    assert.equal(
      evaluateMergeRuns(
        [
          { workflowName: 'rerun spot', event: 'workflow_run', status: 'completed', conclusion: 'success', createdAt: '2026-12-05T15:24:57Z' },
          { workflowName: 'deploy prod', event: 'workflow_run', status: 'completed', conclusion: 'skipped', createdAt: '2026-12-05T15:24:57Z' },
          { workflowName: 'manual maintenance prod', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', createdAt: '2026-12-05T15:26:00Z' },
          { workflowName: 'Sonar freshness', event: 'schedule', status: 'completed', conclusion: 'success', createdAt: '2026-12-05T15:27:00Z' },
        ],
        { elapsedSec: 30 },
      ).verdict,
      'PENDENTE',
    );
    // Stale workflow_run deploy from an earlier commit (created before our CI finished) must not skip deploy grace or fake failure
    assert.equal(
      evaluateMergeRuns(
        [
          { workflowName: 'CI', event: 'push', status: 'in_progress', conclusion: '', attempt: 1, createdAt: '2026-12-05T15:24:38Z' },
          { workflowName: 'deploy prod', event: 'workflow_run', status: 'completed', conclusion: 'failure', createdAt: '2026-12-05T15:24:57Z' },
        ],
        { elapsedSec: 60 },
      ).verdict,
      'PENDENTE',
    );
    assert.equal(
      evaluateMergeRuns(
        [
          { workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'success', createdAt: '2026-12-05T15:24:38Z', updatedAt: '2026-12-05T15:40:36Z' },
          { workflowName: 'deploy prod', event: 'workflow_run', status: 'completed', conclusion: 'success', createdAt: '2026-12-05T15:24:57Z', updatedAt: '2026-12-05T15:25:15Z' },
        ],
        { elapsedSec: 960, ciSuccessAtSec: 958 },
      ).verdict,
      'PENDENTE',
    );
  });

  it('waits for parallel deploys (deploy prod + deploy admin prod) and flags cancelled deploy as DEPLOY_FALHOU', () => {
    assert.equal(
      evaluateMergeRuns(
        [
          { workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'success', updatedAt: '2026-12-05T17:18:58Z' },
          { workflowName: 'deploy prod', event: 'workflow_run', status: 'completed', conclusion: 'success', createdAt: '2026-12-05T17:19:00Z' },
          { workflowName: 'deploy admin prod', event: 'workflow_run', status: 'in_progress', conclusion: '', createdAt: '2026-12-05T17:19:00Z' },
        ],
        { elapsedSec: 200, ciSuccessAtSec: 50 },
      ).verdict,
      'PENDENTE',
    );
    assert.equal(
      evaluateMergeRuns([
        { workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'success', updatedAt: '2026-12-05T17:18:58Z' },
        { workflowName: 'deploy prod', event: 'workflow_run', status: 'completed', conclusion: 'cancelled', createdAt: '2026-12-05T17:19:00Z' },
      ]).verdict,
      'DEPLOY_FALHOU',
    );
    assert.equal(
      evaluateMergeRuns([
        { workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'cancelled' },
        { workflowName: 'rerun spot', event: 'workflow_run', status: 'in_progress', conclusion: '' },
      ]).verdict,
      'PENDENTE',
    );
  });

  it('detects CI_FALHOU, DEPLOY_FALHOU and SUPERSEDED', () => {
    assert.equal(
      evaluateMergeRuns([{ workflowName: 'CI', status: 'completed', conclusion: 'failure' }]).verdict,
      'CI_FALHOU',
    );
    assert.equal(
      evaluateMergeRuns([
        { workflowName: 'CI', status: 'completed', conclusion: 'success' },
        { workflowName: 'deploy prod', status: 'completed', conclusion: 'failure' },
      ]).verdict,
      'DEPLOY_FALHOU',
    );
    assert.equal(
      evaluateMergeRuns([{ workflowName: 'CI', status: 'completed', conclusion: 'cancelled' }]).verdict,
      'SUPERSEDED',
    );
  });

  it('classifies prod-check output accurately', () => {
    const ok = classifyProdCheckOutput(`== versão que está atendendo
acme-api 4d2b584: 1.2
== taxa de respostas 5xx por serviço (últimos 10 min; o alerta dispara acima de 1%)
acme-api: 0%
== erros mais frequentes da versão 4d2b584 (últimos 30 min, até 200 linhas)
nenhum
== resultado
a versão 4d2b584 está atendendo`);
    assert.equal(ok.verdict, 'PUBLICADO_OK');

    const alert = classifyProdCheckOutput(`== taxa de respostas 5xx por serviço
acme-api: 2.4%
== erros mais frequentes da versão 4d2b584
TypeError: boom
== resultado
a versão 4d2b584 está atendendo`);
    assert.equal(alert.verdict, 'PROD_ALERTA');

    const noGrafana = classifyProdCheckOutput(`== commit 4d2b584 (fix)
== pipeline deste commit
CI: success (2026-12-03T00:00:00Z)
== sem acesso ao Grafana (/home/x/.secrets/acme-grafana.env não existe): só o pipeline foi conferido`);
    assert.equal(noGrafana.verdict, 'PROD_NAO_CONFERIDA');
    assert.equal(classifyProdCheckOutput('').verdict, 'PROD_NAO_CONFERIDA');

    const headerOnly = classifyProdCheckOutput(`== versão que está atendendo (requisições por segundo, últimos 10 min)
curl: (28) Operation timed out`);
    assert.equal(headerOnly.verdict, 'PROD_NAO_CONFERIDA');

    const errorsUnread = classifyProdCheckOutput(`== versão que está atendendo (requisições por segundo, últimos 10 min)
acme-api 4d2b584: 1.2
== taxa de respostas 5xx por serviço (últimos 10 min; o alerta dispara acima de 1%)
acme-api: 0%
== linhas de log de erro por versão (últimos 30 min)
não consegui ler esta consulta no Grafana
== erros mais frequentes da versão 4d2b584 (últimos 30 min, até 200 linhas)
não consegui ler esta consulta no Grafana
== resultado
a versão 4d2b584 está atendendo em 1 serviço(s)
não consegui ler 2 consulta(s) acima: a produção NÃO foi conferida por inteiro`);
    assert.equal(errorsUnread.verdict, 'PROD_NAO_CONFERIDA');
    assert.equal(errorsUnread.hasNewErrors, false);

    const emptyErrorsSection = classifyProdCheckOutput(`== taxa de respostas 5xx por serviço (últimos 10 min; o alerta dispara acima de 1%)
acme-api: 0%
== erros mais frequentes da versão 4d2b584 (últimos 30 min, até 200 linhas)
== resultado
a versão 4d2b584 está atendendo em 1 serviço(s)
curl: (22) The requested URL returned error: 404`);
    assert.equal(emptyErrorsSection.verdict, 'PROD_NAO_CONFERIDA');
    assert.equal(emptyErrorsSection.hasNewErrors, false);

    const realErrorWithTheSameWords = classifyProdCheckOutput(`== erros mais frequentes da versão 4d2b584 (últimos 30 min, até 200 linhas)
3x não consegui ler o arquivo de configuração
== resultado
a versão 4d2b584 está atendendo em 1 serviço(s)`);
    assert.equal(realErrorWithTheSameWords.verdict, 'PROD_ALERTA');

    const servingUnread = classifyProdCheckOutput(`== versão que está atendendo (requisições por segundo, últimos 10 min)
não consegui ler esta consulta no Grafana
== erros mais frequentes da versão 4d2b584 (últimos 30 min, até 200 linhas)
nenhum
== resultado
não consegui ler no Grafana quais versões estão atendendo, então a versão 4d2b584 ainda NÃO aparece atendendo: a produção NÃO foi conferida`);
    assert.equal(servingUnread.verdict, 'PROD_NAO_CONFERIDA');

    const alertBeatsUnread = classifyProdCheckOutput(`== taxa de respostas 5xx por serviço
acme-api: 2.4%
== erros mais frequentes da versão 4d2b584
não consegui ler esta consulta no Grafana
== resultado
a versão 4d2b584 está atendendo em 1 serviço(s)`);
    assert.equal(alertBeatsUnread.verdict, 'PROD_ALERTA');

    const text = formatTextOutput({ mode: 'review', repo: 'acme/acme-fe', pr: 1817, verdict: 'LIMPO', action: 'ok', readCount: 1 });
    assert.match(text, /acme\/acme-fe#1817/);
    assert.match(text, /leituras: 1\/6/);

    const timedOutWithReview = formatTextOutput({
      mode: 'review',
      repo: 'acme/acme-api',
      pr: 6195,
      verdict: 'TIMEOUT',
      action: 'Tempo limite atingido.',
      readCount: 1,
      latestEvent: {
        firstLine: 'Li o commit `abcdef1`. 1 achado: 1 bloqueia, 0 notas.',
        url: 'https://github.com/acme/acme-api/pull/6195#issuecomment-1',
        body: 'detalhe',
      },
    });
    assert.match(timedOutWithReview, /parecer: Li o commit `abcdef1`/);
    assert.match(timedOutWithReview, /comentario: https:\/\/github\.com\/acme\/acme-api\/pull\/6195#issuecomment-1/);
  });
});

describe('org sync after merge', () => {
  const repo = normalizeRepo('org-github');
  const sha = 'b'.repeat(40);
  const success = { url: 'https://example.org/run/42', event: 'push', headBranch: 'main', headSha: sha, databaseId: 42,
    workflowName: 'Sync Skills to All Repos', status: 'completed', conclusion: 'success' };
  const contract = '<!-- contract:start -->\nshared\n<!-- contract:end -->\n';
  const config = { groups: { web: { repos: ['web'], folders: ['shared'], exclude: ['private'] } },
    keep: { web: ['local'] } };
  const blob = (text) => ({ content: Buffer.from(text).toString('base64') });
  const dir = (path, sha) => ({ path, sha, type: 'tree' });
  const api = {
    [`repos/${repo}/git/trees/${sha}?recursive=1`]: { tree: [
      { path: 'skills/sync-config.json', type: 'blob', sha: 'config' },
      { path: 'contract/CONTRACT.md', type: 'blob', sha: 'contract' },
      dir('skills/shared/check', 'one'), dir('skills/shared/private', 'two'),
    ] },
    [`repos/${repo}/git/blobs/config`]: blob(JSON.stringify(config)),
    [`repos/${repo}/git/blobs/contract`]: blob(contract),
    'repos/acme/web/git/trees/main': { tree: [
      dir('.claude', 'claude'), { path: 'AGENTS.md', type: 'blob', sha: 'agents' },
    ] },
    'repos/acme/web/git/trees/claude': { tree: [dir('skills', 'skills')] },
    'repos/acme/web/git/trees/skills': { tree: [dir('check', 'one'), dir('local', 'local')] },
    'repos/acme/web/git/blobs/agents': blob('# Web\n' + contract),
  };
  async function check(patch = {}, step = 'success', overrides = {}) {
    const runs = await fetchCommitRuns(repo, sha, async (args) => {
      if (args[0] === 'api') return overrides[args[1]] ?? api[args[1]];
      if (args[1] === 'list') {
        assert.equal(args[args.indexOf('--workflow') + 1], 'sync-skills.yml');
        return [{ ...success, ...patch }];
      }
      assert.deepEqual(args.slice(0, 3), ['run', 'view', '42']);
      return { jobs: [{ name: 'sync', conclusion: 'success',
        steps: [{ name: 'Sync skills to repos based on config', conclusion: step }] }] };
    });
    return evaluateMergeRuns(runs, { repo, elapsedSec: 90 });
  }

  it('reports synchronization separately from production', async () => {
    assert.equal((await check()).verdict, 'SYNC_OK');
    assert.equal((await check({ status: 'in_progress', conclusion: null })).done, false);
    const failure = await check({ conclusion: 'failure' });
    assert.equal(failure.verdict, 'SYNC_FALHOU');
    assert.ok(formatTextOutput(failure).includes(success.url));
    assert.equal((await check({ conclusion: 'cancelled' })).verdict, 'SYNC_NAO_CONFIRMADA');
    assert.equal((await check({}, 'skipped')).verdict, 'SYNC_NAO_CONFIRMADA');
  });

  it('rejects incomplete evidence or a destination overwritten by another sync', async () => {
    for (const overrides of [
      { [`repos/${repo}/git/blobs/config`]: blob('{"groups":{}}') },
      { [`repos/${repo}/git/blobs/config`]: blob('invalid') },
      { 'repos/acme/web/git/blobs/agents': blob('missing contract') },
      { 'repos/acme/web/git/trees/skills': { truncated: true } },
      { 'repos/acme/web/git/trees/skills': { tree: [dir('check', 'old')] } },
      { 'repos/acme/web/git/trees/skills': { tree: [dir('check', 'one'), dir('private', 'two')] } },
    ]) {
      assert.equal((await check({}, 'success', overrides)).verdict, 'SYNC_NAO_CONFIRMADA');
    }
  });

  it('requires an automatic sync on main for the watched revision', async () => {
    for (const patch of [{ headBranch: 'other' }, { headSha: 'a'.repeat(40) }, { event: 'workflow_dispatch' }]) {
      assert.equal((await check(patch)).verdict, 'SEM_WORKFLOW');
    }
    assert.equal(evaluateMergeRuns([], { repo }).done, false);
    assert.notEqual(evaluateMergeRuns([success], { repo: 'acme-api' }).verdict, 'SYNC_OK');
  });
});

describe('review policy and repo special cases come from the config', () => {
  const head = '3e6f72a900000000000000000000000000000000';
  const snapshot = (body, extra = {}) => ({
    headRefOid: head,
    latestCommitDate: '2026-12-03T14:46:50Z',
    statusCheckRollup: [{ name: 'review', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'x', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    claudeWorkflowRuns: [],
    comments: [{ author: { login: 'claude' }, createdAt: '2026-12-03T14:50:00Z', body }],
    ...extra,
  });
  const withConfig = async (patch, fn) => {
    useConfig({ ...fixture, ...patch, review: { ...fixture.review, ...patch.review } });
    try {
      return await fn();
    } finally {
      useConfig(fixture);
    }
  };

  it('uses the configured read cap, approver and tier tag', async () => {
    const policy = { review: { maxReads: 2, approver: 'responsavel', tierTag: 'Risco alto', alternateReviewer: '' } };
    await withConfig(policy, () => {
      const capped = evaluateReviewSnapshot(snapshot('Segunda leitura. Li o commit `3e6f72a`. 1 achado: 1 bloqueia, 0 notas.'));
      assert.equal(capped.verdict, 'TETO_2_LEITURAS');
      assert.match(capped.action, /escale ao responsavel/);
      assert.equal(parseReviewComment({ author: { login: 'claude' }, body: '**Terceira leitura: não li.**' }).kind, 'seventh_read_refusal');
      assert.equal(parseReviewComment({ author: { login: 'claude' }, body: '**Sétima leitura: não li.**' }), null);
      const refused = evaluateReviewSnapshot(snapshot('**Terceira leitura: não li.** O PR já teve 2 leituras.'));
      assert.equal(refused.verdict, 'TETO_2_LEITURAS');
      assert.match(refused.action, /Teto de 2 leituras.*3a leitura/);
      const tier = evaluateReviewSnapshot(snapshot('[Risco alto] Li o commit `3e6f72a`. 0 bloqueiam, 0 notas.'));
      assert.equal(tier.verdict, 'RISCO_ALTO_SIGN_OFF');
      assert.match(tier.action, /classificada como Risco alto.*sign-off do responsavel/);
      assert.equal(parseReviewComment({ author: { login: 'claude' }, body: '[Faixa 3] Li o commit `3e6f72a`. 0 bloqueiam.' }), null);
      const crash = evaluateReviewSnapshot(snapshot('**Revisão do Claude não publicada.** Veja o run.', {
        comments: [{ author: { login: 'github-actions' }, createdAt: '2026-12-03T14:50:00Z', body: '**Revisão do Claude não publicada.**' }],
      }));
      assert.equal(crash.verdict, 'REVISAO_FALHOU');
      assert.doesNotMatch(crash.action, /revisor alternativo|TOOLING/);
    });
    const crash = evaluateReviewSnapshot(snapshot('', {
      comments: [{ author: { login: 'github-actions' }, createdAt: '2026-12-03T14:50:00Z', body: '**Revisão do Claude não publicada.**' }],
    }));
    assert.match(crash.action, /siga workspace\/TOOLING\.md \(revisor alternativo\)\./);
  });

  it('an org without a tier tag never reads a tier', async () => {
    await withConfig({ review: { tierTag: null } }, () => {
      const parsed = parseReviewComment({ author: { login: 'claude' }, body: '[Faixa 3] Li o commit `3e6f72a`. 0 bloqueiam, 0 notas.' });
      assert.equal(parsed, null);
      assert.equal(parseReviewComment({ author: { login: 'claude' }, body: 'Li o commit `3e6f72a`. 0 bloqueiam, 0 notas.' }).isTier3, false);
    });
  });

  it('counts an independent review only with the configured marker and only on automated-review repos', async () => {
    const author = { login: 'dev' };
    const runId = '77';
    const crash = { author: { login: 'github-actions' }, body: `**Revisão do Claude não publicada.** https://github.com/acme/acme-api/actions/runs/${runId}` };
    const record = { head: 'a'.repeat(40), provider: 'openai', model: 'm', blockers: 0, tier: 1, round: 1, runId };
    const declaration = (marker) => ({ author, body: `${marker}\n${JSON.stringify(record)}` });
    const count = (repo, marker) => reviewHistory({ repo, author, comments: [crash, declaration(marker)] }).count;
    assert.equal(count('acme/acme-api', fixture.review.independentMarker), 1);
    assert.equal(count('acme/acme-api', '<!-- other-independent-review:v1 -->'), 0);
    assert.equal(count('acme/acme-mobile', fixture.review.independentMarker), 0);
    await withConfig({ review: { independentMarker: '' } }, () => {
      const history = reviewHistory({ repo: 'acme/acme-api', author, comments: [crash, { author, body: 'plain comment' }] });
      assert.equal(history.count, 0);
      assert.equal(history.invalidDeclaration, false);
    });
  });

  it('maps the org repo alias both ways and checks the configured code check', async () => {
    await withConfig({ repoAliases: { infra: '.github' }, codeChecks: { 'acme-api': { workflow: 'Gate', job: 'all' } } }, () => {
      assert.equal(normalizeRepo('infra'), 'acme/.github');
      assert.equal(localCloneName('acme/.github'), 'infra');
      const clean = '**Nenhum achado.** Li o commit `3e6f72a`.';
      const green = { status: 'COMPLETED', conclusion: 'SUCCESS' };
      const rollup = [{ ...green, name: 'PR check', workflowName: 'PR check' }];
      assert.equal(evaluateReviewSnapshot({ ...snapshot(clean), repo: 'acme/acme-api', statusCheckRollup: rollup }).verdict, 'CHECK_NAO_CONFIRMADO');
      rollup.push({ ...green, name: 'all', workflowName: 'Gate' });
      assert.equal(evaluateReviewSnapshot({ ...snapshot(clean), repo: 'acme/acme-api', statusCheckRollup: rollup }).verdict, 'LIMPO');
    });
  });

  it('uses the configured apply workflow instead of a deploy for repos that apply', async () => {
    const sha = 'd'.repeat(40);
    const repo = 'acme/acme-infra';
    const run = { databaseId: 9, headBranch: 'main', headSha: sha, event: 'push', workflowName: 'terraform', status: 'completed', conclusion: 'success' };
    const query = async (args) => args[1] === 'view'
      ? { jobs: [{ name: 'live', steps: [{ name: 'plan', conclusion: 'success' }] }] }
      : args.includes('push') ? [run] : [];
    assert.equal(evaluateMergeRuns(await fetchCommitRuns(repo, sha, query), { repo }).verdict, 'SEM_DEPLOY');
    await withConfig({ applyWorkflows: { 'acme-infra': { workflow: 'terraform', job: 'live', steps: ['plan'] } } }, async () => {
      assert.equal(evaluateMergeRuns(await fetchCommitRuns(repo, sha, query), { repo }).verdict, 'PIPELINE_OK');
    });
  });
});
