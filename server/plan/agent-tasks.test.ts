import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, kvSet, kvGet } from '../db.ts';
import { createTask, applyReport, deployPr, listTasks, pendingQuestion, continueTask, spokenAnswer, confirmOp, declineOp } from './agent-tasks.ts';
import type { AgentConfig } from './agent.ts';

const cfg: AgentConfig = { repo: 'me/agent', workflow: 'agent.yml', deployWorkflow: 'deploy.yml', ref: 'main', token: 'SECRET-TOKEN', maxPerHour: 100 };
const T0 = Date.parse('2026-12-10T12:00:00Z');
const MIN = 60_000;
const SHA = 'a'.repeat(40);
let seq = 0;
const tid = () => (++seq).toString(16).padStart(16, '0');

beforeEach(() => {
  db.prepare('DELETE FROM agent_prs').run();
  db.prepare('DELETE FROM agent_tasks').run();
  kvSet('agent:deploys', '[]');
});

const state = (repo: string, n: number) => (db.prepare('SELECT state FROM agent_prs WHERE repo = ? AND number = ?').get(repo, n) as { state: string }).state;
const prsCount = () => (db.prepare('SELECT COUNT(*) AS c FROM agent_prs').get() as { c: number }).c;
const taskRow = (id: string) => db.prepare('SELECT status, reply, run FROM agent_tasks WHERE id = ?').get(id) as { status: string; reply: string | null; run: string | null };
const pr = (over: Record<string, unknown> = {}) => ({ repo: 'app', number: 7, url: 'https://github.com/me/app/pull/7', title: 'Fix', head: SHA, ...over });

function seed(prOver: Record<string, unknown> = {}, now = T0) {
  const id = tid();
  createTask(id, 'do it', now);
  applyReport({ task: id, prs: [pr(prOver)] }, cfg, now);
  return id;
}

function fakeFetch(status = 204) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(status === 204 ? null : JSON.stringify({ message: 'bad' }), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test('createTask: status sent, keeps only 30 newest with their PRs', () => {
  const first = tid();
  createTask(first, 'hello', T0);
  assert.equal(taskRow(first).status, 'sent');
  applyReport({ task: first, prs: [pr()] }, cfg, T0);
  assert.equal(prsCount(), 1);
  const ids: string[] = [];
  for (let i = 1; i <= 30; i++) { const id = tid(); ids.push(id); createTask(id, 't', T0 + i * 1000); }
  const n = (db.prepare('SELECT COUNT(*) AS c FROM agent_tasks').get() as { c: number }).c;
  assert.equal(n, 30);
  assert.equal(db.prepare('SELECT 1 FROM agent_tasks WHERE id = ?').get(first), undefined);
  assert.equal(prsCount(), 0);
  assert.ok(db.prepare('SELECT 1 FROM agent_tasks WHERE id = ?').get(ids[29]));
});

test('applyReport: running -> done, late running does not roll back, reply kept', () => {
  const id = tid();
  createTask(id, 'x', T0);
  applyReport({ task: id, status: 'running' }, cfg, T0);
  assert.equal(taskRow(id).status, 'running');
  applyReport({ task: id, status: 'done', text: 'готово' }, cfg, T0);
  assert.deepEqual({ ...taskRow(id) }, { status: 'done', reply: 'готово', run: null });
  applyReport({ task: id, status: 'running', text: 'ещё' }, cfg, T0);
  assert.equal(taskRow(id).status, 'done');
  assert.equal(taskRow(id).reply, 'готово');

  const f = tid();
  createTask(f, 'x', T0);
  applyReport({ task: f, status: 'failed', text: 'сломалось' }, cfg, T0);
  assert.deepEqual({ ...taskRow(f) }, { status: 'failed', reply: 'сломалось', run: null });
});

test('applyReport: unknown/invalid task ignored, invalid run url not stored', () => {
  const id = tid();
  createTask(id, 'x', T0);
  applyReport({ task: tid(), status: 'done', prs: [pr()] }, cfg, T0);
  applyReport({ task: 'zz', status: 'done' }, cfg, T0);
  applyReport({ task: 123, status: 'done' }, cfg, T0);
  assert.equal(taskRow(id).status, 'sent');
  assert.equal(prsCount(), 0);
  applyReport({ task: id, status: 'running', run: 'http://evil.com/x' }, cfg, T0);
  assert.equal(taskRow(id).run, null);
  assert.equal(taskRow(id).status, 'running');
  applyReport({ task: id, status: 'bogus' }, cfg, T0);
  assert.equal(taskRow(id).status, 'running');
  const run = 'https://github.com/me/agent/actions/runs/123';
  applyReport({ task: id, status: 'done', run, text: 'ok' }, cfg, T0);
  assert.equal(taskRow(id).run, run);
});

test('applyReport: PR validation', () => {
  const id = tid();
  createTask(id, 'x', T0);
  const bad = [
    pr({ url: 'https://github.com/evil/app/pull/7' }),
    pr({ url: 'https://github.com/me/app/pull/7/files' }),
    pr({ url: 'http://github.com/me/app/pull/7' }),
    pr({ url: 'https://github.com/me/app/pull/8' }),
    pr({ head: 'a'.repeat(39) }),
    pr({ head: 'a'.repeat(41) }),
    pr({ head: 'G'.repeat(40) }),
    pr({ repo: 'a/b', url: 'https://github.com/me/a/b/pull/7' }),
    pr({ number: 0, url: 'https://github.com/me/app/pull/0' }),
  ];
  const r = applyReport({ task: id, prs: bad }, cfg, T0);
  assert.equal(prsCount(), 0);
  assert.deepEqual(r.prs, []);
  const ok = applyReport({ task: id, prs: [pr()] }, cfg, T0);
  assert.equal(ok.prs.length, 1);
  assert.equal(state('app', 7), 'open');
});

test('applyReport: [WIP] title marks wip; repeat report neither duplicates nor resets state', () => {
  const id = tid();
  createTask(id, 'x', T0);
  applyReport({ task: id, prs: [pr({ title: '[WIP] draft' })] }, cfg, T0);
  assert.equal((db.prepare('SELECT wip FROM agent_prs').get() as { wip: number }).wip, 1);

  const id2 = seed({ repo: 'other', url: 'https://github.com/me/other/pull/7' });
  db.prepare("UPDATE agent_prs SET state = 'deploying' WHERE repo = 'other'").run();
  const again = applyReport({ task: id2, prs: [pr({ repo: 'other', url: 'https://github.com/me/other/pull/7' })] }, cfg, T0);
  assert.equal(again.prs.length, 0);
  assert.equal(state('other', 7), 'deploying');
  assert.equal(prsCount(), 2);
});

test('applyReport: deploy report only moves from deploying/merged', () => {
  seed();
  let r = applyReport({ deploy: { repo: 'app', number: 7, state: 'deployed' } }, cfg, T0);
  assert.equal(r.deploy, undefined);
  assert.equal(state('app', 7), 'open');
  db.prepare("UPDATE agent_prs SET state = 'deploying'").run();
  r = applyReport({ deploy: { repo: 'app', number: 7, state: 'merged' } }, cfg, T0);
  assert.deepEqual(r.deploy, { repo: 'app', number: 7, state: 'merged' });
  r = applyReport({ deploy: { repo: 'app', number: 7, state: 'deployed', run: 'https://github.com/me/agent/actions/runs/9', note: 'ok' } }, cfg, T0);
  assert.equal(state('app', 7), 'deployed');
  // terminal: further reports do nothing
  r = applyReport({ deploy: { repo: 'app', number: 7, state: 'deploy_failed' } }, cfg, T0);
  assert.equal(r.deploy, undefined);
  assert.equal(state('app', 7), 'deployed');
  // invalid state is ignored
  db.prepare("UPDATE agent_prs SET state = 'deploying'").run();
  applyReport({ deploy: { repo: 'app', number: 7, state: 'open' } }, cfg, T0);
  assert.equal(state('app', 7), 'deploying');
});

test('applyReport: old {text} format returns text and writes nothing', () => {
  const r = applyReport({ text: '  привет  ' }, cfg, T0);
  assert.equal(r.ok, true);
  assert.equal(r.text, 'привет');
  assert.deepEqual(r.prs, []);
  assert.equal(prsCount(), 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM agent_tasks').get() as { c: number }).c, 0);
  assert.equal(applyReport(null, cfg, T0).text, '');
});

test('deployPr: success -> deploying, correct dispatch, second call refused without fetch', async () => {
  seed();
  const { f, calls } = fakeFetch();
  const r = await deployPr('app', 7, cfg, f, T0);
  assert.equal(r.ok, true);
  assert.equal(state('app', 7), 'deploying');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/me/agent/actions/workflows/deploy.yml/dispatches');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { ref: 'main', inputs: { repo: 'app', pr: '7', sha: SHA } });
  const r2 = await deployPr('app', 7, cfg, f, T0 + 1000);
  assert.equal(r2.ok, false);
  assert.match(r2.message, /уже выкатывается/);
  assert.equal(calls.length, 1);
});

test('deployPr: concurrent calls start exactly one deploy', async () => {
  seed();
  const { f, calls } = fakeFetch();
  const res = await Promise.all([deployPr('app', 7, cfg, f, T0), deployPr('app', 7, cfg, f, T0)]);
  assert.equal(calls.length, 1);
  assert.equal(res.filter((x) => x.ok).length, 1);
});

test('deployPr: refusals (missing, wip, deployed, merged, manual, no cfg) never fetch', async () => {
  const { f, calls } = fakeFetch();
  assert.match((await deployPr('nope', 1, cfg, f, T0)).message, /не найден/);
  assert.equal((await deployPr('app', 7, null, f, T0)).ok, false);
  seed({ title: '[WIP] x' });
  assert.match((await deployPr('app', 7, cfg, f, T0)).message, /WIP/);
  for (const s of ['deployed', 'merged', 'manual']) {
    db.prepare('UPDATE agent_prs SET wip = 0, state = ?').run(s);
    const r = await deployPr('app', 7, cfg, f, T0);
    assert.equal(r.ok, false, s);
    assert.equal(state('app', 7), s);
  }
  assert.equal(calls.length, 0);
});

test('deployPr: dispatch error (422) rolls back to open, message has no token', async () => {
  seed();
  const { f, calls } = fakeFetch(422);
  const r = await deployPr('app', 7, cfg, f, T0);
  assert.equal(r.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(state('app', 7), 'open');
  assert.ok(!r.message.includes(cfg.token));
  // thrown fetch also rolls back
  const boom = (async () => { throw new TypeError('x'); }) as unknown as typeof fetch;
  const r2 = await deployPr('app', 7, cfg, boom, T0 + 1000);
  assert.equal(r2.ok, false);
  assert.equal(state('app', 7), 'open');
  assert.ok(!r2.message.includes(cfg.token));
});

test('deployPr: deploy_failed can be retried', async () => {
  seed();
  db.prepare("UPDATE agent_prs SET state = 'deploy_failed'").run();
  const { f, calls } = fakeFetch();
  assert.equal((await deployPr('app', 7, cfg, f, T0)).ok, true);
  assert.equal(calls.length, 1);
});

test('deployPr: stale deploying (>30 min) can be restarted, fresh cannot', async () => {
  seed();
  const { f, calls } = fakeFetch();
  await deployPr('app', 7, cfg, f, T0);
  assert.equal((await deployPr('app', 7, cfg, f, T0 + 29 * MIN)).ok, false);
  assert.equal(calls.length, 1);
  assert.equal((await deployPr('app', 7, cfg, f, T0 + 31 * MIN)).ok, true);
  assert.equal(calls.length, 2);
  assert.equal(state('app', 7), 'deploying');
});

test('deployPr: at most 5 deploys per hour', async () => {
  seed();
  kvSet('agent:deploys', JSON.stringify([1, 2, 3, 4, 5].map((i) => T0 - i * MIN)));
  const { f, calls } = fakeFetch();
  const r = await deployPr('app', 7, cfg, f, T0);
  assert.equal(r.ok, false);
  assert.match(r.message, /5 деплоев в час/);
  assert.equal(calls.length, 0);
  assert.equal(state('app', 7), 'open');
  // old entries fall out of the window
  assert.equal((await deployPr('app', 7, cfg, f, T0 + 56 * MIN)).ok, true);
  assert.equal(JSON.parse(kvGet('agent:deploys')!).length, 4); // 3 still inside the hour + the new one
});

test('listTasks: stale statuses, short sha, PRs bound to their task', () => {
  const a = tid(), b = tid(), c = tid(), d = tid();
  createTask(a, 'a', T0);
  createTask(b, 'b', T0 + 1000);
  createTask(c, 'c', T0 + 2000);
  createTask(d, 'd', T0 + 3000);
  applyReport({ task: b, status: 'running' }, cfg, T0 + 1000);
  applyReport({ task: c, status: 'done', text: 'r' }, cfg, T0 + 2000);
  applyReport({ task: a, prs: [pr()] }, cfg, T0);
  applyReport({ task: d, prs: [pr({ repo: 'lib', number: 3, url: 'https://github.com/me/lib/pull/3' })] }, cfg, T0 + 3000);
  db.prepare("UPDATE agent_prs SET state = 'deploying', updated = ? WHERE repo = 'app'").run(new Date(T0).toISOString());

  const fresh = listTasks(T0 + 10 * MIN);
  const by = (l: ReturnType<typeof listTasks>, id: string) => l.find((t) => t.id === id)!;
  assert.equal(by(fresh, a).status, 'sent');
  assert.equal(by(fresh, a).prs[0].state, 'deploying');

  const late = listTasks(T0 + 41 * MIN);
  assert.equal(by(late, a).status, 'stale');
  assert.equal(by(late, b).status, 'stale');
  assert.equal(by(late, c).status, 'done');
  assert.equal(by(late, a).prs[0].state, 'stale');
  assert.equal(by(late, a).prs[0].sha, 'aaaaaaa');
  assert.deepEqual(by(late, a).prs.map((p) => p.repo), ['app']);
  assert.deepEqual(by(late, d).prs.map((p) => p.repo), ['lib']);
  assert.deepEqual(by(late, b).prs, []);
  assert.deepEqual(late.map((t) => t.id), [d, c, b, a]);
  // listing never writes the stale state
  assert.equal(state('app', 7), 'deploying');
  // deploying 29 min is not stale
  assert.equal(by(listTasks(T0 + 29 * MIN), a).prs[0].state, 'deploying');
});

test('applyReport: an updated PR (new commits) gets its new head and becomes deployable again', async () => {
  const id = seed();
  db.prepare("UPDATE agent_prs SET state = 'deploy_failed' WHERE repo = 'app' AND number = 7").run();
  const NEW = 'b'.repeat(40);
  const r = applyReport({ task: id, prs: [pr({ head: NEW, title: 'Fix v2' })] }, cfg, T0 + MIN);
  assert.equal(r.prs.length, 1); // the chat gets a fresh "Деплоить" button
  const row = db.prepare("SELECT head, title, state FROM agent_prs WHERE repo = 'app' AND number = 7").get() as { head: string; title: string; state: string };
  assert.deepEqual({ ...row }, { head: NEW, title: 'Fix v2', state: 'open' });
  // A running or finished deploy is never reset.
  for (const st of ['deploying', 'deployed', 'merged']) {
    db.prepare('UPDATE agent_prs SET state = ?, head = ? WHERE repo = ? AND number = ?').run(st, SHA, 'app', 7);
    applyReport({ task: id, prs: [pr({ head: NEW })] }, cfg, T0 + 2 * MIN);
    assert.equal(state('app', 7), st);
  }
});

test('deployPr: one deploy per repository at a time', async () => {
  seed();
  seed({ number: 8, url: 'https://github.com/me/app/pull/8' });
  seed({ repo: 'other', number: 8, url: 'https://github.com/me/other/pull/8' });
  const { f, calls } = fakeFetch();
  assert.equal((await deployPr('app', 7, cfg, f, T0)).ok, true);
  const busy = await deployPr('app', 8, cfg, f, T0 + MIN);
  assert.equal(busy.ok, false);
  assert.match(busy.message, /app#7/);
  assert.equal(state('app', 8), 'open');
  assert.equal((await deployPr('other', 8, cfg, f, T0 + MIN)).ok, true); // another repo is fine
  assert.equal((await deployPr('app', 8, cfg, f, T0 + 31 * MIN)).ok, true); // after the first one went stale
  assert.equal(calls.length, 3);
});

test('question: agent asks, owner answers, the same task continues', () => {
  const id = tid();
  createTask(id, 'добавь тёмную тему', T0);
  applyReport({ task: id, status: 'running' }, cfg, T0);
  const r = applyReport({ task: id, status: 'question', text: '❓ В каком проекте: app или other-app?' }, cfg, T0 + MIN);
  assert.equal(r.question, id);
  assert.equal(taskRow(id).status, 'question');
  assert.equal(pendingQuestion(T0 + 2 * MIN), id);
  assert.equal(pendingQuestion(T0 + 3 * 60 * MIN), null); // older than 2 hours: a new request is a new task
  const req = continueTask(id, 'в app', T0 + 2 * MIN)!;
  assert.match(req, /Исходный запрос: добавь тёмную тему/);
  assert.match(req, /Твой вопрос: В каком проекте: app или other-app\?/);
  assert.match(req, /Ответ пользователя: в app/);
  assert.ok(req.length <= 2000);
  assert.equal(taskRow(id).status, 'sent');
  assert.equal(pendingQuestion(T0 + 3 * MIN), null);
  assert.equal(continueTask(id, 'ещё раз', T0 + 3 * MIN), null); // not waiting any more
  // A question never goes stale and never comes from a finished task.
  applyReport({ task: id, status: 'done', text: 'готово' }, cfg, T0 + 4 * MIN);
  assert.equal(applyReport({ task: id, status: 'question', text: '?' }, cfg, T0 + 5 * MIN).question, undefined);
});

test('applyReport: a PR in a project without the deploy button is "manual"', () => {
  const id = seed({ repo: 'other-app', url: 'https://github.com/me/other-app/pull/3', number: 3, deployable: false });
  assert.equal(state('other-app', 3), 'manual');
  const t = listTasks(T0).find((x) => x.id === id)!;
  assert.match(t.prs[0].note!, /GitHub/);
  seed(); // deployable by default (old reports have no flag)
  assert.equal(state('app', 7), 'open');
});

test('spokenAnswer: only an explicit "ответ" continues a waiting task', () => {
  assert.equal(spokenAnswer('ответ: в app'), 'в app');
  assert.equal(spokenAnswer('Ответ, второй вариант'), 'второй вариант');
  assert.equal(spokenAnswer('ответ — да'), 'да');
  assert.equal(spokenAnswer('запиши идею'), null);
  assert.equal(spokenAnswer('ответь клиенту'), null);
  assert.equal(spokenAnswer('ответ сервера падает, почини'), null);
  assert.equal(spokenAnswer('ответ:'), null);
});

test('ops: pending operations from the own run of the task, confirm once, report only for a running one', async () => {
  const id = tid();
  createTask(id, 'удали старый репо', T0);
  const run = 'https://github.com/me/agent/actions/runs/777';
  // Ops from another run are ignored.
  assert.equal(applyReport({ task: id, status: 'done', run, opsRun: '778', ops: [{ id: 'aaaaaaaa', title: 'x' }] }, cfg, T0).ops.length, 0);
  const r = applyReport({ task: id, status: 'done', run, opsRun: '777', ops: [{ id: 'deadbeef', title: 'УДАЛИТЬ репозиторий me/old' }, { id: 'BAD', title: 'y' }, { id: 'cafebabe' }] }, cfg, T0);
  assert.deepEqual(r.ops, [{ run: '777', id: 'deadbeef', title: 'УДАЛИТЬ репозиторий me/old' }]);
  // A repeated report doesn't duplicate.
  assert.equal(applyReport({ task: id, status: 'done', run, opsRun: '777', ops: [{ id: 'deadbeef', title: 'другое' }] }, cfg, T0).ops.length, 0);

  const calls: any[] = [];
  const ok = (async (url: string, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response(null, { status: 204 }); }) as typeof fetch;
  // A result for an op that isn't running changes nothing.
  assert.equal(applyReport({ op: { run: '777', id: 'deadbeef', state: 'done' } }, cfg, T0).op, undefined);
  const c1 = await confirmOp('777', 'deadbeef', cfg, ok, T0 + MIN);
  assert.ok(c1.ok, c1.message);
  assert.match(calls[0].url, /confirm\.yml\/dispatches$/);
  assert.deepEqual(calls[0].body.inputs, { run: '777', op: 'deadbeef' });
  assert.equal((await confirmOp('777', 'deadbeef', cfg, ok, T0 + MIN)).ok, false); // double tap
  assert.equal(calls.length, 1);
  assert.deepEqual(applyReport({ op: { run: '777', id: 'deadbeef', state: 'done', note: '✅ удалено' } }, cfg, T0 + 2 * MIN).op, { state: 'done' });
  const card = listTasks(T0 + 2 * MIN).find((t) => t.id === id)!;
  assert.deepEqual(card.ops.map((o) => [o.state, o.note]), [['done', '✅ удалено']]);
});

test('ops: decline, expiry and dispatch failure', async () => {
  const id = tid();
  createTask(id, 'влей PR', T0);
  const run = 'https://github.com/me/agent/actions/runs/900';
  applyReport({ task: id, status: 'done', run, opsRun: '900', ops: [{ id: '11111111', title: 'Влить PR' }, { id: '22222222', title: 'Архивировать' }, { id: '33333333', title: 'Создать' }] }, cfg, T0);
  assert.ok(declineOp('900', '11111111', T0));
  assert.equal(declineOp('900', '11111111', T0), false);
  assert.equal((await confirmOp('900', '11111111', cfg, fetch, T0)).ok, false);
  assert.match((await confirmOp('900', '22222222', cfg, fetch, T0 + 25 * 60 * MIN)).message, /устарело/);
  const fail = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
  assert.equal((await confirmOp('900', '33333333', cfg, fail, T0 + MIN)).ok, false);
  const ops = listTasks(T0 + MIN).find((t) => t.id === id)!.ops;
  assert.deepEqual(ops.map((o) => o.state).sort(), ['declined', 'pending', 'pending']); // failed dispatch → back to pending
  // A timeout may have started the run: the op stays "running", and "Да" can't run it a second time.
  const hang = (async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); }) as unknown as typeof fetch;
  assert.match((await confirmOp('900', '33333333', cfg, hang, T0 + 2 * MIN)).message, /проверь на GitHub/);
  assert.equal((await confirmOp('900', '33333333', cfg, hang, T0 + 3 * MIN)).message, 'уже выполняется');
});
