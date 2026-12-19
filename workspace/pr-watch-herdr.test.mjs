import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchHerdr } from './pr-watch.mjs';

const pane = 'w1:p2';
const session = { kind: 'id', value: 'original', agent: 'codex' };
const original = { pane_id: pane, agent_session: session, agent_status: 'working' };

async function simulate(end, { start = original, wakePane = pane, notify = true } = {}) {
  const calls = [];
  const snapshots = [start, end];
  const exec = async (cmd, args) => {
    assert.equal(cmd, 'herdr');
    if (args.join(' ') === 'agent list') {
      return { stdout: JSON.stringify({ result: { agents: [snapshots.shift()].filter(Boolean) } }) };
    }
    calls.push(args);
  };
  const finish = await watchHerdr({ notify, wakePane }, pane, exec);
  await finish('pr-watch: LIMPO', 'summary');
  return calls;
}

test('Herdr envia só o veredito para a mesma conversa em repouso', async () => {
  for (const agent_status of ['idle', 'done']) {
    assert.deepEqual(await simulate({ ...original, agent_status }), [
      ['notification', 'show', 'pr-watch: LIMPO', '--body', 'summary'],
      ['agent', 'prompt', pane, 'pr-watch: LIMPO'],
    ]);
  }
});

test('Herdr omite o prompt se a conversa mudou, está ocupada ou não foi identificada', async () => {
  const idle = { ...original, agent_status: 'idle' };
  for (const end of [null, original, { ...idle, agent_status: 'blocked' },
    { ...idle, agent_session: { ...session, value: 'different' } },
    { ...idle, agent_session: null }, { ...idle, pane_id: 'other' }]) {
    assert.deepEqual(await simulate(end, { notify: false }), []);
  }
  for (const opts of [{ start: null }, { wakePane: null }, { wakePane: 'other' }]) {
    assert.deepEqual(await simulate(idle, { ...opts, notify: false }), []);
  }
});

test('Herdr indisponível não impede a entrega em stdout', async () => {
  const finish = await watchHerdr({ notify: true, wakePane: pane }, pane, async () => { throw Error('offline'); });
  await finish('title', 'body');
});
