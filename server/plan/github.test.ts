import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isGhQuestion, ghAnswer } from './github.ts';

test('isGhQuestion: state questions yes, changes no', () => {
  for (const q of ['что с CI?', 'упал ли деплой в lifestats', 'какие у меня открытые PR', 'есть новые issue?', 'что там на гитхабе']) assert.ok(isGhQuestion(q), q);
  for (const q of ['почини CI в lifestats', 'смержи PR 5', 'создай issue про сон', 'добавь тест', 'запиши заметку', 'перезапусти деплой']) assert.equal(isGhQuestion(q), false, q);
});

test('ghAnswer: GET only, token never in the answer, failures summarised', async () => {
  process.env.GITHUB_READ_TOKEN = 'ghp_SECRET_test';
  process.env.GITHUB_READ_REPOS = 'app-one,bad name,app-two';
  const seen: { url: string; method?: string; auth?: string }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    seen.push({ url, method: init.method, auth: (init.headers as Record<string, string>).Authorization });
    const body = url.endsWith('/user') ? { login: 'owner1' }
      : url.includes('/app-one/actions') ? { workflow_runs: [{ status: 'completed', conclusion: 'failure', name: 'CI', updated_at: '2026-12-10T10:00:00Z', html_url: 'https://github.com/x/1' }] }
      : url.includes('/app-two/actions') ? { workflow_runs: [{ status: 'completed', conclusion: 'success', name: 'CI', updated_at: '2026-12-10T11:00:00Z', html_url: 'https://github.com/x/2' }] }
      : { total_count: 0, items: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const a = await ghAnswer('что с CI?', fake, Date.parse('2026-12-10T12:00:00Z'));
  assert.ok(seen.every((x) => x.method === 'GET'));
  assert.ok(!seen.some((x) => /bad name/.test(x.url)), 'only valid repo names');
  assert.match(a.text, /❌ failure app-one · CI · 2 ч назад/);
  assert.match(a.text, /✅ success app-two/);
  assert.equal(a.speech, 'CI упал: app-one. Подробности в Телеграме.');
  assert.ok(!a.text.includes('SECRET') && !a.speech.includes('SECRET'));
  const down = await ghAnswer('что с CI?', (async () => new Response('', { status: 401 })) as unknown as typeof fetch);
  assert.match(down.text, /GitHub 401/);
  assert.ok(!down.text.includes('SECRET'));
  delete process.env.GITHUB_READ_TOKEN; delete process.env.GITHUB_READ_REPOS;
});

test('isGhQuestion: more change verbs go to the agent', () => {
  for (const q of ['смёржи PR', 'откати деплой', 'разберись, почему упал CI']) assert.equal(isGhQuestion(q), false, q);
});
