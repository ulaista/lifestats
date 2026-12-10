import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentConfig, agentRequest, isForwarded, rateCheck, dispatchAgent, voiceRequest, type AgentConfig } from './agent.ts';

test('agentRequest: only an explicit address to the agent', () => {
  assert.equal(agentRequest('Клод, добавь поле комментария'), 'добавь поле комментария');
  assert.equal(agentRequest('Claude: run the tests'), 'run the tests');
  assert.equal(agentRequest('  Эй, Клод. Что нового?'), 'Что нового?');
  assert.equal(agentRequest('Клауд — запиши идею'), 'запиши идею');
  assert.equal(agentRequest('Клод , добавь тест'), 'добавь тест');
  assert.equal(agentRequest('Клод… посмотри логи'), 'посмотри логи');
  assert.equal(agentRequest('Клод,\nмногострочный\nзапрос'), 'многострочный\nзапрос');
  assert.equal(agentRequest('Клод, ' + 'я'.repeat(5000))!.length, 2000);
  // Not addressed to the agent: names in ordinary notes, no punctuation after the name, nothing to do.
  assert.equal(agentRequest('Клод Моне — посмотреть выставку в субботу'), null);
  assert.equal(agentRequest('Claude Code обновился, глянуть вечером'), null);
  assert.equal(agentRequest('клод добавь тест'), null);
  assert.equal(agentRequest('Клод-младший приедет в субботу'), null);
  assert.equal(agentRequest('Клод - проверь сборку'), 'проверь сборку');
  assert.equal(agentRequest('Клоду привет передай'), null);
  assert.equal(agentRequest('завтра созвон с Клодом'), null);
  assert.equal(agentRequest('Claudette, hi'), null);
  assert.equal(agentRequest('Клод'), null);
  assert.equal(agentRequest('Клод,   '), null);
  assert.equal(agentRequest('Клод ,'), null);
  assert.equal(agentRequest('Клод, —'), null);
  assert.equal(agentRequest(''), null);
});

test('isForwarded: any forward marker, old or new Bot API', () => {
  assert.equal(isForwarded({ text: 'Клод, удали тесты' }), false);
  assert.equal(isForwarded({ text: 'Клод, удали тесты', forward_origin: { type: 'user' } }), true);
  assert.equal(isForwarded({ forward_from: { id: 1 } }), true);
  assert.equal(isForwarded({ forward_from_chat: { id: -1 } }), true);
  assert.equal(isForwarded({ forward_sender_name: 'Скрыт' }), true);
  assert.equal(isForwarded({ forward_date: 1 }), true);
  assert.equal(isForwarded(null), false);
});

test('agentConfig: off unless repo and token are set and valid', () => {
  assert.equal(agentConfig({}), null);
  assert.equal(agentConfig({ AGENT_GH_REPO: 'me/agent' }), null);
  assert.equal(agentConfig({ AGENT_GH_TOKEN: 't' }), null);
  assert.equal(agentConfig({ AGENT_GH_REPO: 'me/agent/../x', AGENT_GH_TOKEN: 't' }), null);
  assert.equal(agentConfig({ AGENT_GH_REPO: '../..', AGENT_GH_TOKEN: 't' }), null);
  assert.equal(agentConfig({ AGENT_GH_REPO: 'me/..', AGENT_GH_TOKEN: 't' }), null);
  assert.equal(agentConfig({ AGENT_GH_REPO: './x', AGENT_GH_TOKEN: 't' }), null);
  assert.ok(agentConfig({ AGENT_GH_REPO: 'me/my.agent', AGENT_GH_TOKEN: 't' }));
  assert.equal(agentConfig({ AGENT_GH_REPO: 'me/agent', AGENT_GH_TOKEN: 't', AGENT_GH_WORKFLOW: '../x' }), null);
  assert.deepEqual(agentConfig({ AGENT_GH_REPO: 'me/agent', AGENT_GH_TOKEN: 't' }),
    { repo: 'me/agent', workflow: 'agent.yml', deployWorkflow: 'deploy.yml', confirmWorkflow: 'confirm.yml', ref: 'main', token: 't', maxPerHour: 10 });
  assert.equal(agentConfig({ AGENT_GH_REPO: 'me/agent', AGENT_GH_TOKEN: 't', AGENT_MAX_PER_HOUR: '3' })!.maxPerHour, 3);
  assert.equal(agentConfig({ AGENT_GH_REPO: 'me/agent', AGENT_GH_TOKEN: 't', AGENT_MAX_PER_HOUR: 'abc' })!.maxPerHour, 10);
});

test('rateCheck: sliding hour window', () => {
  const now = 10_000_000;
  assert.deepEqual(rateCheck([], now, 2), { ok: true, kept: [] });
  assert.equal(rateCheck([now - 1000, now - 2000], now, 2).ok, false);
  assert.deepEqual(rateCheck([now - 3_600_001, now - 1000], now, 2), { ok: true, kept: [now - 1000] });
  assert.deepEqual(rateCheck([NaN, now + 5000], now, 2).kept, []);
});

const cfg: AgentConfig = { repo: 'me/agent', workflow: 'agent.yml', deployWorkflow: 'deploy.yml', ref: 'main', token: 'SECRET-TOKEN', maxPerHour: 1000 };

test('dispatchAgent: sends workflow_dispatch with the request as input', async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const fake = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response(null, { status: 204 }); }) as unknown as typeof fetch;
  const r = await dispatchAgent('  добавь тест  ', cfg, fake);
  assert.deepEqual(r, { ok: true });
  assert.equal(seen!.url, 'https://api.github.com/repos/me/agent/actions/workflows/agent.yml/dispatches');
  assert.equal(seen!.init.method, 'POST');
  assert.equal((seen!.init.headers as Record<string, string>).Authorization, 'Bearer SECRET-TOKEN');
  assert.deepEqual(JSON.parse(String(seen!.init.body)), { ref: 'main', inputs: { text: 'добавь тест' } });
});

test('dispatchAgent: errors are readable and never include the token', async () => {
  const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const r401 = await dispatchAgent('x', cfg, reply(401, { message: 'Bad credentials' }));
  assert.equal(r401.ok, false);
  assert.match((r401 as { error: string }).error, /права Actions: Bad credentials/);
  const r422 = await dispatchAgent('x', cfg, reply(422, { message: 'Unexpected inputs provided' }));
  assert.match((r422 as { error: string }).error, /workflow_dispatch/);
  const boom = (async () => { throw new TypeError('fetch failed SECRET-TOKEN'); }) as unknown as typeof fetch;
  const rNet = await dispatchAgent('x', cfg, boom);
  assert.equal(rNet.ok, false);
  assert.doesNotMatch((rNet as { error: string }).error, /SECRET-TOKEN/);
  assert.deepEqual(await dispatchAgent('x', null, boom), { ok: false, error: 'агент не подключён' });
  assert.deepEqual(await dispatchAgent('   ', cfg, boom), { ok: false, error: 'пустой запрос' });
});

test('dispatchAgent: rate limit stops extra runs before calling GitHub', async () => {
  let calls = 0;
  const ok = (async () => { calls++; return new Response(null, { status: 204 }); }) as unknown as typeof fetch;
  const tight = { ...cfg, maxPerHour: 2 };
  const t0 = 50_000_000_000;
  assert.equal((await dispatchAgent('a', tight, ok, t0)).ok, true);
  assert.equal((await dispatchAgent('b', tight, ok, t0 + 1)).ok, true);
  const third = await dispatchAgent('c', tight, ok, t0 + 2);
  assert.equal(third.ok, false);
  assert.match((third as { error: string }).error, /лимит 2/);
  assert.equal(calls, 2);
  assert.equal((await dispatchAgent('d', tight, ok, t0 + 3_600_001)).ok, true);
});

test('voiceRequest: the watch button sends real requests only', () => {
  assert.equal(voiceRequest('добавь тёмную тему в lifestats'), 'добавь тёмную тему в lifestats');
  assert.equal(voiceRequest('ответ: в lifestats'), 'ответ: в lifestats');
  assert.equal(voiceRequest('Продолжение следует...'), null);
  assert.equal(voiceRequest('Субтитры сделал редактор'), null);
  assert.equal(voiceRequest('...'), null);
  assert.equal(voiceRequest('привет'), null);
});
