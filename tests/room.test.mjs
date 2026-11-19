import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Room, approvalResult } from '../src/room.mjs';
import { createServer } from '../server.mjs';
import { FakeCodex } from './fake-codex.mjs';

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-room-test-'));
  const codex = new FakeCodex(options);
  const room = new Room(codex, root);
  await room.init();
  t.after(async () => { if (room.store.owner) { await room.close(); } });

  return { root, codex, room };
}

async function until(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) {
      return;
    }

    await new Promise(resolve => setTimeout(resolve, 10));
  }

  throw new Error('Fixture condition timed out');
}

test('three ordered roles preserve tools, enforce role policies and persist results', async t => {
  const { room, codex } = await fixture(t);
  await room.start({ topic: 'fixture' });
  await room.idle();
  assert.equal(room.run.status, 'completed');
  assert.equal(codex.turns.length, 3);

  const starts = codex.calls.filter(call => call.method === 'thread/start');
  assert.deepEqual(starts.map(call => call.params.sandbox), ['read-only', 'workspace-write', 'read-only']);

  for (const call of starts) {
    assert.equal(call.params.modelProvider, 'openai');
    assert.equal(call.params.config.web_search, 'live');
    assert.equal(Object.hasOwn(call.params.config, 'mcp_servers'), false);
    assert.equal(Object.hasOwn(call.params.config, 'plugins'), false);
  }

  assert.equal((await room.load(room.run.id)).roles[2].result.passed, true);
});

test('review rejection and omitted user criteria cannot be promoted to completion', async t => {
  for (const options of [{ rejectReview: true }, { omitCriteria: true }]) {
    const { room } = await fixture(t, options);
    await room.start({ topic: 'fixture', acceptance: ['user condition'] });
    await room.idle();
    assert.equal(room.run.status, 'needs_changes');
  }
});

test('API key authentication does not silently incur API-key usage', async t => {
  const { room, codex } = await fixture(t, { auth: 'apiKey' });
  await room.start({ topic: 'fixture' });
  await room.idle();
  assert.equal(room.run.status, 'failed');
  assert.equal(codex.turns.length, 0);
});

test('stop pauses queue, preserves completed role, and ignores late results', async t => {
  const { room, codex } = await fixture(t, { holdRole: 'worker' });
  const first = await room.start({ topic: 'first' });
  const second = await room.start({ topic: 'second' });
  await until(() => codex.turns.length === 2 && room.run.roles[1].turnId);
  const late = codex.turns.at(-1);
  await room.stop();
  await room.idle();
  codex.finish(late);
  assert.equal((await room.load(first.id)).status, 'stopped');
  assert.equal((await room.load(first.id)).roles[0].status, 'completed');
  assert.equal((await room.load(first.id)).roles[1].result, null);
  assert.equal((await room.load(second.id)).status, 'queued');
  assert.equal(room.queueState().paused, true);
});

test('approval requires run and turn identity and rejects replay', async t => {
  const { room, codex } = await fixture(t, { approval: true });
  await room.start({ topic: 'fixture' });
  await until(() => room.run.status === 'awaiting_approval');
  assert.equal(codex.responses.length, 0);
  await assert.rejects(room.answer(99, { decision: 'accept', runId: 'old-run', turnId: 'old-turn' }));

  const answer = { decision: 'accept', runId: room.run.id, turnId: room.active.state.turnId };
  await room.answer(99, answer);
  await assert.rejects(room.answer(99, answer));
  await room.idle();
  assert.equal(room.run.status, 'completed');
  assert.deepEqual(codex.responses[0].result, { decision: 'accept' });
  assert.deepEqual(approvalResult({ method: 'mcpServer/elicitation/request' }, { decision: 'accept', content: { agreed: true } }), { action: 'accept', content: { agreed: true } });
});

test('HTTP authentication, attachment, isolated HTML preview and file boundaries', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-room-http-'));
  const app = await createServer(root, new FakeCodex());
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await new Promise(resolve => app.server.close(resolve)); });

  const base = 'http://127.0.0.1:' + app.server.address().port;
  const headers = { 'x-room-token': app.token, 'content-type': 'application/json' };
  const post = (url, body) => fetch(base + url, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await fetch(base + '/api/state', { headers: { ...headers, origin: 'https://untrusted.invalid' } })).status, 403);

  const source = '<script>document.body.dataset.test="passed"</script><p>Fixture</p>';
  const upload = await post('/api/upload', { name: 'fixture.html', content: Buffer.from(source).toString('base64') });
  const file = await upload.json();
  assert.equal(upload.status, 200);
  assert.equal(await (await fetch(base + '/api/file?path=' + file.path, { headers })).text(), source);

  const preview = await (await post('/api/preview', { path: file.path })).json();
  const page = await fetch(base + preview.url);
  assert.match(page.headers.get('content-security-policy'), /sandbox allow-scripts allow-forms/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /allow-same-origin/);
  assert.equal(await page.text(), source);
  assert.equal((await post('/api/upload', { name: '../bad.txt', content: '' })).status, 400);
  assert.equal((await post('/api/upload', { name: 'CON.txt', content: '' })).status, 400);

  await fs.writeFile(path.join(root, 'private.txt'), 'private');
  assert.equal((await fetch(base + '/api/file?path=../private.txt', { headers })).status, 400);
  await fs.symlink(root, path.join(app.room.workspace, 'link'), 'junction');
  assert.equal((await fetch(base + '/api/file?path=link/private.txt', { headers })).status, 400);
  const requests = await Promise.all([post('/api/start', { topic: 'HTTP fixture', requestId: 'same' }), post('/api/start', { topic: 'HTTP fixture', requestId: 'same' })]);
  const results = await Promise.all(requests.map(response => response.json()));
  assert.equal(results[0].id, results[1].id);
  await app.room.idle();
});

test('FIFO queue serializes concurrent requests, deduplicates pending content and durable keys', async t => {
  const { room, codex, root } = await fixture(t);
  await room.pause(true);

  const [first, duplicate, second] = await Promise.all([
    room.start({ topic: 'one', requestId: 'one' }), room.start({ topic: 'one', requestId: 'one' }), room.start({ topic: 'two', requestId: 'two' }),
  ]);

  assert.equal(first.id, duplicate.id);
  assert.equal(duplicate.duplicate, true);
  assert.equal((await room.start({ topic: 'one', requestId: 'another' })).id, first.id);
  assert.equal(codex.turns.length, 0);
  await assert.rejects(room.start({ topic: 'changed', requestId: 'one' }));
  await room.pause(false);
  await room.idle();
  assert.equal(codex.turns.length, 6);
  assert.match(codex.turns[0].input, /one/);
  assert.match(codex.turns[3].input, /two/);
  await room.close();

  const restored = new Room(new FakeCodex(), root);
  await restored.init();
  t.after(() => restored.close());
  assert.equal((await restored.start({ topic: 'one', requestId: 'one' })).id, first.id);
  assert.equal((await restored.start({ topic: 'one', requestId: 'another' })).id, first.id);
  assert.equal((await restored.load(second.id)).status, 'completed');
});

test('saved workflow is versioned, snapshotted, and user criteria reach every role', async t => {
  const { room, codex } = await fixture(t);
  const saved = await room.saveWorkflow({ name: 'report', procedure: 'read\nwrite', acceptance: 'evidence required' });
  await room.pause(true);
  const run = await room.start({ topic: 'report one', workflowId: saved.id });
  await room.saveWorkflow({ id: saved.id, name: 'report', procedure: 'changed', acceptance: 'changed' });
  assert.deepEqual((await room.load(run.id)).workflow.procedure, ['read', 'write']);
  assert.equal(room.state.workflows[0].version, 2);
  await room.pause(false);
  await room.idle();
  assert.ok(codex.turns.every(turn => turn.input.includes('evidence required')));
  assert.equal(room.run.status, 'completed');
});

test('safe failures retry only failed role with bounded attempts', async t => {
  const { room, codex } = await fixture(t, { failures: { reviewer: 1 } });
  await room.start({ topic: 'retry', maxRetries: 1, retryDelaySeconds: 1 });
  await room.idle();
  assert.equal(room.run.status, 'completed');
  assert.deepEqual(codex.counts, { manager: 1, worker: 1, reviewer: 2 });
  assert.equal(room.run.roles[2].attempts.length, 2);
});

test('exhausted retries fail without an unbounded loop', async t => {
  const { room, codex } = await fixture(t, { failures: { manager: 10 } });
  await room.start({ topic: 'retry', maxRetries: 1, retryDelaySeconds: 1 });
  await room.idle();
  assert.equal(room.run.status, 'failed');
  assert.equal(codex.counts.manager, 2);
});

test('potential external side effects block automatic replay unless repeat-safe was set', async t => {
  const { room, codex } = await fixture(t, { failures: { worker: 1 }, effects: true });
  await room.start({ topic: 'upload', maxRetries: 2 });
  await room.idle();
  assert.equal(room.run.status, 'recovery_required');
  assert.equal(room.state.paused, true);
  assert.equal(codex.counts.worker, 1);
});

test('repeat-safe verification repair reuses manager and is bounded', async t => {
  const { room, codex } = await fixture(t, { rejectFirstReview: true });
  await room.start({ topic: 'repair', repeatSafe: true, maxRetries: 1, retryDelaySeconds: 1 });
  await room.idle();
  assert.equal(room.run.status, 'completed');
  assert.deepEqual(codex.counts, { manager: 1, worker: 2, reviewer: 2 });
  assert.match(codex.turns[3].input, /이전 검증의 수정 요청/);
});

test('restart preserves queue and checkpoints; explicit resume skips completed manager', async t => {
  const { room, codex, root } = await fixture(t, { holdRole: 'worker' });
  const first = await room.start({ topic: 'first' });
  const second = await room.start({ topic: 'second' });
  await until(() => codex.turns.length === 2 && room.run.roles[1].turnId);
  await room.close();
  codex.options.holdRole = null;

  const restored = new Room(codex, root);
  await restored.init();
  t.after(() => restored.close());
  assert.equal(restored.queueState().paused, true);
  assert.deepEqual(restored.state.queue, [second.id]);
  await restored.cancel(second.id);
  await restored.resume(first.id);
  await restored.idle();
  assert.equal(restored.run.status, 'completed');
  assert.deepEqual(codex.counts, { manager: 1, worker: 2, reviewer: 1 });
});

test('crash after Codex completion recovers remote result without repeating that role', async t => {
  const { room, codex, root } = await fixture(t);
  const first = await room.start({ topic: 'crash' });
  await room.idle();
  const run = await room.load(first.id);
  run.roles[2].result = null;
  run.roles[2].status = 'running';
  run.status = 'running';
  await room.save();
  // Simulate a process ending between its remote completion and local checkpoint.
  await room.store.close();
  room.closed = true;

  const restored = new Room(codex, root);
  await restored.init();
  t.after(() => restored.close());
  assert.equal(restored.run.status, 'interrupted');
  await restored.resume(first.id);
  await restored.idle();
  assert.equal(restored.run.status, 'completed');
  assert.equal(codex.turns.length, 3);
});

test('second server cannot use the same persisted queue', async t => {
  const { root } = await fixture(t);
  await assert.rejects(createServer(root, new FakeCodex()), /이미 실행 중/);
});

test('stop during retry delay does not begin another attempt or consume queued work', async t => {
  const { room, codex } = await fixture(t, { failures: { manager: 10 } });
  await room.start({ topic: 'first', maxRetries: 3, retryDelaySeconds: 60 });
  await room.start({ topic: 'second' });
  await until(() => room.run.status === 'retry_wait');
  await room.stop();
  await room.idle();
  assert.equal(codex.counts.manager, 1);
  assert.equal(room.run.status, 'stopped');
  assert.equal(room.state.queue.length, 1);
});

test('connection failure retries before any model turn', async t => {
  const { room, codex } = await fixture(t, { connectionFailures: 1 });
  await room.start({ topic: 'connection retry', maxRetries: 1, retryDelaySeconds: 1 });
  await room.idle();
  assert.equal(room.run.status, 'completed');
  assert.equal(codex.accountReads, 2);
  assert.equal(codex.turns.length, 3);
});

test('a previous turn still in progress is not replayed during recovery', async t => {
  const { room, codex, root } = await fixture(t, { holdRole: 'worker' });
  const saved = await room.start({ topic: 'in-flight' });
  await until(() => codex.turns.length === 2 && room.run.roles[1].turnId);
  await room.close();
  codex.turns.at(-1).status = 'inProgress';

  const restored = new Room(codex, root);
  await restored.init();
  t.after(() => restored.close());
  await restored.resume(saved.id);
  await restored.idle();
  assert.equal(restored.run.status, 'recovery_required');
  assert.equal(codex.turns.length, 2);
});

test('corrupt persisted state is preserved and does not silently reset the queue', async t => {
  const { room, root } = await fixture(t);
  await room.close();
  const filename = path.join(root, 'data', 'workflow-state.json');
  await fs.writeFile(filename, 'not JSON');
  const restored = new Room(new FakeCodex(), root);
  await assert.rejects(restored.init(), /읽을 수 없습니다/);
  assert.equal(await fs.readFile(filename, 'utf8'), 'not JSON');
  assert.equal(restored.store.owner, null);
});

test('legacy sessions are imported with completed evidence and original bytes preserved', async t => {
  const { room, root } = await fixture(t);
  await room.start({ topic: 'legacy fixture' });
  await room.idle();
  const legacy = structuredClone(room.run);
  delete legacy.workflow;
  delete legacy.retryCounts;
  await room.close();
  await fs.unlink(path.join(root, 'data', 'workflow-state.json'));
  const filename = path.join(root, 'data', legacy.id + '.json');
  const original = JSON.stringify(legacy);
  await fs.writeFile(filename, original);
  const restored = new Room(new FakeCodex(), root);
  await restored.init();
  t.after(() => restored.close());
  assert.equal(restored.run.status, 'completed');
  assert.equal(restored.run.roles[2].result.passed, true);
  assert.equal(await fs.readFile(filename, 'utf8'), original);
});
